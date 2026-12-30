const express = require('express')
const Joi = require('joi')
const rateLimit = require('express-rate-limit')
const authenticate = require('../middleware/auth')
const tenantScope = require('../middleware/tenantScope')
const db = require('../config/database')
const { processChange, pullData, logSync } = require('../services/syncService')
const { recordDevice, headerDeviceId } = require('../services/appDevices')
const { PUSH_ENTITIES } = require('../services/writes')
const { minAppVersion, isTooOld } = require('../helpers/appVersion')
const { joiMsg, validateBody, validateQuery } = require('../helpers/constants')

const router = express.Router()

const syncPushLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { error: 'Too many sync pushes, please try again later' },
})

// ── Validation ──────────────────────────────────────────────────

// One change. Validated per item (not as part of the batch) so a single bad
// entry becomes an error result for itself instead of a 400 for the whole push.
const changeSchema = Joi.object({
  // Every registered write service, plus the legacy `cows` alias
  entityType: Joi.string()
    .valid(...Object.keys(PUSH_ENTITIES))
    .required(),
  action: Joi.string().valid('create', 'update', 'delete').required(),
  id: Joi.string().uuid().required(),
  data: Joi.object().allow(null),
  // Server updated_at the phone last saw (clash detection); absent for offline-created records
  baseUpdatedAt: Joi.string().isoDate().allow(null),
  // Legacy phone clock timestamp — accepted but no longer used for conflict resolution
  updatedAt: Joi.string().isoDate().allow(null),
})

const pushSchema = Joi.object({
  deviceId: Joi.string().uuid().required(),
  changes: Joi.array().items(Joi.object().unknown(true)).min(1).max(100).required(),
})

const pullQuerySchema = Joi.object({
  since: Joi.string().isoDate().optional(),
  full: Joi.string().valid('1').optional(),
  // Sent by clients that prune by the reported window; older builds get full milk history
  windowed: Joi.string().valid('1').optional(),
  // Tables the phone only just got (an app update): sent whole, not just since `since`
  fresh: Joi.string()
    .pattern(/^[A-Za-z]+(,[A-Za-z]+)*$/)
    .max(500)
    .optional(),
  deviceId: Joi.string().uuid().optional(),
})

// ── Minimum app version (Phase 35 slice 4) ──────────────────────
// A build older than MIN_APP_VERSION may not sync. Answered with 429 on purpose: every
// built app (and its service worker) treats other 4xx as "this data is bad" and counts
// it against the queued entries; 429 leaves them queued untouched, to send after the
// update. The rate limiter's own 429 carries no `code`.
const UPDATE_REQUIRED = 'APP_UPDATE_REQUIRED'

/** Refuses a too-old build: logs it, records the device, answers 429. true = refused. */
async function refuseOldApp(req, res, action: 'push' | 'pull', ownDeviceId) {
  const min = minAppVersion()
  if (!min || !isTooOld(req.get('x-app-version'), min)) return false
  try {
    const deviceId = ownDeviceId || headerDeviceId(req) || 'unknown'
    await logSync(req.user.id, deviceId, action, 0, 'failed', UPDATE_REQUIRED, req.farmId)
    await recordDevice(req, ownDeviceId)
  } catch (e) {
    console.error('[sync] logSync failed:', e.message)
  }
  res.status(429).json({
    error: 'This app version is too old to sync. Update the app.',
    code: UPDATE_REQUIRED,
    min_version: min,
  })
  return true
}

// ── Routes ──────────────────────────────────────────────────────

// GET /api/sync/health — lightweight connectivity check (no auth)
router.get('/health', (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() })
})

// POST /api/sync/push — push client changes to server
router.post('/push', syncPushLimiter, authenticate, tenantScope, async (req, res, next) => {
  try {
    const { error, value } = validateBody(pushSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })

    const { deviceId, changes } = value
    if (await refuseOldApp(req, res, 'push', deviceId)) return

    // Changes apply in queue order. Each runs in its own savepoint inside this
    // transaction: a failed item rolls back only itself (partial success is by design).
    const results = await db.transaction(async (trx) => {
      const batchResults = []
      for (const raw of changes) {
        const { error: changeError, value: change } = changeSchema.validate(raw, {
          stripUnknown: true,
        })
        if (changeError) {
          batchResults.push({
            id: raw.id,
            entityType: raw.entityType,
            status: 'error',
            error: joiMsg(changeError),
            code: 'INVALID_CHANGE',
            retryable: false,
          })
          continue
        }
        batchResults.push(await processChange(change, req.user, req.farmId, trx))
      }
      return batchResults
    })

    // Determine overall status
    const errorCount = results.filter((r) => r.status === 'error').length
    let status = 'success'
    if (errorCount === changes.length) status = 'failed'
    else if (errorCount > 0) status = 'partial'

    try {
      await logSync(req.user.id, deviceId, 'push', changes.length, status, null, req.farmId)
      await recordDevice(req, deviceId)
    } catch (e) {
      console.error('[sync] logSync failed:', e.message)
    }

    res.json({ results })
  } catch (err) {
    next(err)
  }
})

// GET /api/sync/pull — pull server data to client
router.get('/pull', authenticate, tenantScope, async (req, res, next) => {
  try {
    const { error, value } = validateQuery(pullQuerySchema, req.query)
    if (error) return res.status(400).json({ error: joiMsg(error) })
    if (await refuseOldApp(req, res, 'pull', value.deviceId)) return

    const data = await pullData(value.since, value.full === '1', req.farmId, req.user, {
      windowed: value.windowed === '1',
      fresh: value.fresh ? value.fresh.split(',') : [],
    })

    // Count total records for logging
    const totalRecords = Object.entries(data)
      .filter(([key]) => !['syncedAt', 'deleted', 'species', 'farmSpecies'].includes(key))
      .reduce((sum, [, records]) => sum + (Array.isArray(records) ? records.length : 0), 0)

    const deviceId = value.deviceId || headerDeviceId(req) || 'unknown'
    try {
      await logSync(req.user.id, deviceId, 'pull', totalRecords, 'success', null, req.farmId)
      await recordDevice(req, value.deviceId)
    } catch (e) {
      console.error('[sync] logSync failed:', e.message)
    }

    res.json(data)
  } catch (err) {
    next(err)
  }
})

module.exports = router
