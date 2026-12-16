// @ts-nocheck
// ── Web Push device registration ─────────────────────────────────
// A phone opts in by sending its push subscription; the breeding-alert cron
// (cron/breedingAlerts.ts) sends to the stored subscriptions. Every route needs
// can_log_breeding: only those users get breeding alerts.
const express = require('express')
const rateLimit = require('express-rate-limit')
const Joi = require('joi')
const { createHash, randomUUID } = require('crypto')
const db = require('../config/database')
const { vapidPublicKey } = require('../config/env')
const authenticate = require('../middleware/auth')
const authorize = require('../middleware/authorize')
const tenantScope = require('../middleware/tenantScope')
const { joiMsg, validateBody } = require('../helpers/constants')
const { isPushConfigured, sendPush } = require('../helpers/pushNotification')
const { pushLanguage, TEST_PUSH } = require('../helpers/pushText')
const { farmClock } = require('../helpers/farmTime')
const { isAllowedPushEndpoint } = require('../helpers/pushEndpoints')

const router = express.Router()
router.use(authenticate)

// POST /api/push/release — this phone stops getting alerts for whoever had it
// (logout, or a login that may not get breeding alerts). Open to every logged-in
// user: the browser holding the subscription proves the phone is in their hand.
// It can only delete rows with that exact endpoint, whoever owned them.
router.post('/release', async (req, res, next) => {
  try {
    const { error, value } = validateBody(unsubscribeSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })
    await db('push_subscriptions')
      .where({ endpoint_hash: hashEndpoint(value.endpoint) })
      .del()
    res.status(204).end()
  } catch (err) {
    next(err)
  }
})

router.use(tenantScope)
router.use(authorize('can_log_breeding'))

const TEST_PUSH_TTL_SECONDS = 300
/** A user has a handful of phones; more than this is abuse or a bug. */
const MAX_SUBSCRIPTIONS_PER_USER = 10

// Each test push is a request to the push service per phone: 5 per 10 minutes per user
const testPushLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => `push-test:${req.user.id}`,
  message: { error: 'Too many test alerts, please try again in a few minutes' },
})

// ── Validation ───────────────────────────────────────────────────

const subscribeSchema = Joi.object({
  // Only real push services: the server calls this URL later (SSRF guard)
  endpoint: Joi.string()
    .uri({ scheme: 'https' })
    .max(2048)
    .custom((value, helpers) =>
      isAllowedPushEndpoint(value) ? value : helpers.error('any.invalid')
    )
    .messages({ 'any.invalid': 'endpoint is not a known push service' })
    .required(),
  keys: Joi.object({
    p256dh: Joi.string().max(255).required(),
    auth: Joi.string().max(255).required(),
  }).required(),
})

const unsubscribeSchema = Joi.object({
  endpoint: Joi.string().uri({ scheme: 'https' }).max(2048).required(),
})

const shownSchema = Joi.object({ delivery_id: Joi.string().uuid().required() })

const hashEndpoint = (endpoint) => createHash('sha256').update(endpoint).digest('hex')

// The same phone can register twice at once (app open + the enable button): the
// requests collide in the database (deadlock, or a duplicate of the row the other
// just inserted). Running the transaction again sees the other's row and updates it.
const RETRYABLE_DB_CODES = new Set([
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_DUP_ENTRY',
  'SQLITE_BUSY',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
])
const SUBSCRIBE_ATTEMPTS = 4

async function withCollisionRetry(work) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (err) {
      if (attempt >= SUBSCRIBE_ATTEMPTS || !RETRYABLE_DB_CODES.has(err?.code)) throw err
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.random() * 30))
    }
  }
}

function requireConfigured(res) {
  if (isPushConfigured()) return true
  res.status(503).json({ error: 'Push notifications are not set up on this server' })
  return false
}

// ── Routes ───────────────────────────────────────────────────────

// GET /api/push/vapid-key — public key the phone subscribes with
router.get('/vapid-key', (req, res) => {
  if (!requireConfigured(res)) return
  res.json({ publicKey: vapidPublicKey })
})

// GET /api/push/status — is push set up here, and on how many phones is this user subscribed
router.get('/status', async (req, res, next) => {
  try {
    const { count } = await db('push_subscriptions')
      .where({ user_id: req.user.id, farm_id: req.farmId })
      .count('* as count')
      .first()
    res.json({ configured: isPushConfigured(), devices: Number(count) })
  } catch (err) {
    next(err)
  }
})

// POST /api/push/subscribe — register (or refresh) this phone; idempotent
router.post('/subscribe', async (req, res, next) => {
  try {
    const { error, value } = validateBody(subscribeSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })

    // Breeding switched off for the farm: no alerts to register for
    const flag = await db('feature_flags')
      .where({ farm_id: req.farmId, key: 'breeding' })
      .first('enabled')
    if (flag && !flag.enabled) {
      return res.status(409).json({ error: 'Breeding is switched off for this farm' })
    }

    const hash = hashEndpoint(value.endpoint)
    const now = new Date().toISOString()
    const status = await withCollisionRetry(() =>
      db.transaction(async (trx) => {
        // One phone = one user: a phone belongs to whoever is logged in on it (any farm)
        await trx('push_subscriptions')
          .where('endpoint_hash', hash)
          .whereNot('user_id', req.user.id)
          .del()
        const existing = await trx('push_subscriptions')
          .where({ user_id: req.user.id, endpoint_hash: hash })
          .first()
        if (existing) {
          await trx('push_subscriptions').where({ id: existing.id }).update({
            farm_id: req.farmId,
            p256dh: value.keys.p256dh,
            auth: value.keys.auth,
            last_seen_at: now,
          })
          return 200
        }
        // Over the cap: the oldest phones make room (a user's old, forgotten devices)
        const mine = await trx('push_subscriptions')
          .where({ user_id: req.user.id })
          .orderBy('created_at', 'asc')
          .select('id')
        const surplus = mine.length - (MAX_SUBSCRIPTIONS_PER_USER - 1)
        if (surplus > 0) {
          console.warn(
            `[push] user ${req.user.id} is over ${MAX_SUBSCRIPTIONS_PER_USER} phones: removing the ${surplus} oldest`
          )
          await trx('push_subscriptions')
            .whereIn(
              'id',
              mine.slice(0, surplus).map((r) => r.id)
            )
            .del()
        }
        await trx('push_subscriptions').insert({
          id: randomUUID(),
          user_id: req.user.id,
          farm_id: req.farmId,
          endpoint: value.endpoint,
          endpoint_hash: hash,
          p256dh: value.keys.p256dh,
          auth: value.keys.auth,
          created_at: now,
          last_seen_at: now,
        })
        return 201
      })
    )
    res.status(status).json({ subscribed: true })
  } catch (err) {
    next(err)
  }
})

// POST /api/push/unsubscribe — remove this phone (own subscriptions only)
router.post('/unsubscribe', async (req, res, next) => {
  try {
    const { error, value } = validateBody(unsubscribeSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })
    await db('push_subscriptions')
      .where({
        user_id: req.user.id,
        farm_id: req.farmId,
        endpoint_hash: hashEndpoint(value.endpoint),
      })
      .del()
    res.status(204).end()
  } catch (err) {
    next(err)
  }
})

// POST /api/push/test — one test push to the caller's phones
router.post('/test', testPushLimiter, async (req, res, next) => {
  try {
    if (!requireConfigured(res)) return
    const [user, subscriptions] = await Promise.all([
      db('users').where({ id: req.user.id, farm_id: req.farmId }).first('language'),
      db('push_subscriptions').where({ user_id: req.user.id, farm_id: req.farmId }),
    ])
    if (!subscriptions.length) return res.status(404).json({ error: 'No phone is registered yet' })

    const text = TEST_PUSH[pushLanguage(user?.language)]
    const payload = {
      title: text.title,
      body: text.body,
      url: '/breed/notifications',
      type: 'test',
    }
    const result = { sent: 0, failed: 0, gone: 0 }
    for (const subscription of subscriptions) {
      const { outcome } = await sendPush(subscription, payload, {
        ttl: Math.min(TEST_PUSH_TTL_SECONDS, farmClock().secondsToMidnight),
        topic: 'test',
      })
      result[outcome]++
      if (outcome === 'gone') await db('push_subscriptions').where({ id: subscription.id }).del()
    }
    res.json(result)
  } catch (err) {
    next(err)
  }
})

// POST /api/push/shown — the phone shows an alert: record the receipt (own deliveries only)
router.post('/shown', async (req, res, next) => {
  try {
    const { error, value } = validateBody(shownSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })
    const delivery = await db('push_deliveries as d')
      .join('push_subscriptions as s', 's.id', 'd.subscription_id')
      .where('d.id', value.delivery_id)
      .where('s.user_id', req.user.id)
      .where('d.farm_id', req.farmId)
      .first('d.id', 'd.shown_at')
    if (!delivery) return res.status(404).json({ error: 'Delivery not found' })
    if (!delivery.shown_at) {
      await db('push_deliveries')
        .where({ id: delivery.id })
        .update({ shown_at: new Date().toISOString() })
    }
    res.json({ shown: true })
  } catch (err) {
    next(err)
  }
})

module.exports = router
