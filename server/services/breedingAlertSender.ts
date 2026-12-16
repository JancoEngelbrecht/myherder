// @ts-nocheck
// ── Breeding alert sender ────────────────────────────────────────
// Run by cron every 15 minutes (cron/breedingAlerts.ts). For each farm whose rules
// say "now is a send time", sends one push per alert type that has something due
// to every phone of the farm's breeding users.
//
// Delivery rules (plans/breeding-push-alerts.md):
//   - a send time is live for 60 minutes after it, so a late or missed run still
//     sends the 06:00 alert at 06:40, but not at 07:01
//   - "today" is the farm's date (Africa/Johannesburg), not the server's
//   - "sent" is recorded per phone in push_deliveries after the push service
//     accepted it; a failed send is retried by the next run inside the window
//   - the push expires at the farm's midnight and is sent with high urgency
const { randomUUID } = require('crypto')
const { farmClock } = require('../helpers/farmTime')
const { sendPush, isPushConfigured } = require('../helpers/pushNotification')
const { alertText } = require('../helpers/pushText')
const {
  getDueByType,
  loadMuted,
  isMuted,
  ALERT_TYPES,
  RESULT_KEY,
} = require('./breedingDueService')
const { getSettings } = require('./breedingAlertSettings')

/** A send time stays live this many minutes after it. */
const CATCH_UP_MINUTES = 60
/** A claimed-but-unfinished delivery (crashed run) is retried after this long. */
const STALE_CLAIM_MS = 10 * 60 * 1000

const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))

/**
 * Send times of today that are live now: at or up to 60 minutes before the clock.
 * - Only today's times count. A time late in the evening is NOT caught up after
 *   midnight: the alert would be for the previous day's list and its push would
 *   have a full day to live. Times are in 15-minute steps, so a run on time (the
 *   cron runs every 15 minutes) always catches the last one, 23:45.
 * - When the admin changes the send times or days after a time had already passed
 *   today, that time does not fire as a late catch-up: it starts tomorrow. Only a
 *   real change of times/days counts (send_times_changed_at); saving other settings
 *   never suppresses today's retry. Judged against the run's own clock, so a run is
 *   never affected by a change "in its future".
 */
function dueSendTimes(settings, clock, now = new Date()) {
  if (!settings.send_days.includes(clock.weekday)) return []
  const savedAt = settings.send_times_changed_at ? new Date(settings.send_times_changed_at) : null
  const saved = savedAt && savedAt <= now ? farmClock(savedAt) : null
  return settings.send_times.filter((time) => {
    const ago = clock.minutes - minutesOf(time)
    if (ago < 0 || ago > CATCH_UP_MINUTES) return false
    const savedAfterIt = saved && saved.date === clock.date && saved.minutes > minutesOf(time)
    return !savedAfterIt
  })
}

function parseList(value) {
  if (Array.isArray(value)) return value
  try {
    return JSON.parse(value) || []
  } catch {
    return []
  }
}

/** Active users of the farm who get breeding alerts, with their phones. */
async function recipientsFor(db, farmId) {
  const users = await db('users')
    .where({ farm_id: farmId, is_active: true })
    .whereNull('deleted_at')
    .select('id', 'role', 'permissions', 'language')
  const allowed = users.filter(
    (u) =>
      u.role === 'admin' ||
      (u.role === 'worker' && parseList(u.permissions).includes('can_log_breeding'))
  )
  if (!allowed.length) return []
  const subscriptions = await db('push_subscriptions')
    .where({ farm_id: farmId })
    .whereIn(
      'user_id',
      allowed.map((u) => u.id)
    )
  const byUser = new Map(allowed.map((u) => [u.id, u]))
  return subscriptions.map((s) => ({ subscription: s, language: byUser.get(s.user_id).language }))
}

/** Items of one alert type, minus animals muted for it. */
const itemsForType = (due, type, muted) =>
  due[RESULT_KEY[type]].filter((item) => !isMuted(muted, type, item))

/**
 * Claim the (alert, phone) delivery row so two overlapping runs never both send.
 * Returns the row to send, or null when the phone already has it (or another run is on it).
 */
async function claimDelivery(db, { farmId, scopeKey, subscriptionId }, now) {
  const stamp = now.toISOString()
  const id = randomUUID()
  try {
    await db('push_deliveries').insert({
      id,
      farm_id: farmId,
      scope_key: scopeKey,
      subscription_id: subscriptionId,
      status: 'pending',
      attempts: 1,
      created_at: stamp,
    })
    return { id, attempts: 1 }
  } catch (err) {
    const existing = await db('push_deliveries')
      .where({ scope_key: scopeKey, subscription_id: subscriptionId })
      .first()
    if (!existing) throw err // not a duplicate: a real failure
    const stale =
      existing.status === 'pending' && now - Date.parse(existing.created_at) > STALE_CLAIM_MS
    if (existing.status !== 'failed' && !stale) return null
    // Optimistic claim: only one run wins the update
    const claimed = await db('push_deliveries')
      .where({ id: existing.id, status: existing.status, attempts: existing.attempts })
      .update({ status: 'pending', attempts: existing.attempts + 1, created_at: stamp })
    return claimed ? { id: existing.id, attempts: existing.attempts + 1 } : null
  }
}

/** One farm's due alerts: every live send time x alert type x phone. */
async function sendForFarm(db, farm, { clock, now, dryRun, log, startedAt, summary }) {
  const settings = await getSettings(db, farm.id)
  const times = settings.enabled ? dueSendTimes(settings, clock, now) : []
  if (!times.length) return
  const types = ALERT_TYPES.filter((type) => settings.types[type].enabled)
  if (!types.length) return
  summary.farms++

  const recipients = await recipientsFor(db, farm.id)
  if (!recipients.length) {
    log(`[alerts] ${farm.name}: send time live but no phone registered`)
    return
  }
  const due = await getDueByType(db, farm.id, {
    today: clock.date,
    daysAhead: Object.fromEntries(types.map((type) => [type, settings.types[type].days_ahead])),
    types,
  })
  const muted = await loadMuted(db, farm.id)

  for (const time of times) {
    for (const type of types) {
      const items = itemsForType(due, type, muted)
      if (!items.length) continue
      // Sorted so the three tags shown (and the +N) are the same on every phone and run
      const tags = [...new Set(items.map((item) => item.tag_number))].sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true })
      )
      const scopeKey = `${farm.id}:${clock.date}:${time}:${type}`
      if (dryRun) {
        summary.planned += recipients.length
        log(
          `[alerts] ${farm.name} ${time} ${type}: ${tags.length} animal(s) -> ${recipients.length} phone(s): ${tags.join(', ')}`
        )
        continue
      }
      for (const { subscription, language } of recipients) {
        const claim = await claimDelivery(
          db,
          { farmId: farm.id, scopeKey, subscriptionId: subscription.id },
          now
        )
        if (!claim) {
          summary.skipped++
          continue
        }
        const text = alertText(language, type, tags)
        const payload = {
          ...text,
          type,
          url: `/breed/notifications?type=${type}`,
          delivery_id: claim.id,
          farm_id: farm.id,
        }
        const result = await sendPush(subscription, payload, {
          // Counted from the (possibly fake) run time, less what this run has used
          ttl: clock.secondsToMidnight - Math.floor((Date.now() - startedAt) / 1000),
          topic: type,
        })
        if (result.outcome === 'sent') {
          summary.sent++
          // The phone has the push: a bookkeeping failure here must not count it as failed
          try {
            await db('push_deliveries')
              .where({ id: claim.id })
              .update({ status: 'sent', sent_at: new Date().toISOString() })
          } catch (err) {
            log(
              `[alerts] ${farm.name} ${time} ${type}: sent, but could not record it: ${err.message}`
            )
          }
        } else if (result.outcome === 'gone') {
          // The phone is gone: its subscription (and delivery rows) go with it
          await db('push_subscriptions').where({ id: subscription.id }).del()
          summary.gone++
        } else {
          await db('push_deliveries').where({ id: claim.id }).update({ status: 'failed' })
          log(
            `[alerts] ${farm.name} ${time} ${type}: send failed (${result.statusCode ?? 'network'}): ${result.error}`
          )
          summary.failed++
        }
      }
    }
  }
}

/**
 * Send the alerts that are due now.
 * @param db       knex instance
 * @param options  { now?: Date, dryRun?: boolean, log?: (msg) => void }
 */
async function runBreedingAlerts(db, { now = new Date(), dryRun = false, log = () => {} } = {}) {
  const summary = { farms: 0, planned: 0, sent: 0, failed: 0, gone: 0, skipped: 0, errors: 0 }
  if (!isPushConfigured() && !dryRun) {
    log('[alerts] push is not configured (VAPID_* missing): nothing sent')
    return summary
  }
  const startedAt = Date.now()
  const clock = farmClock(now)
  log(
    `[alerts] ${dryRun ? 'DRY RUN, ' : ''}farm time ${clock.date} ${clock.time} (weekday ${clock.weekday})`
  )

  const farms = await db('farms as f')
    .join('feature_flags as ff', function () {
      this.on('ff.farm_id', 'f.id').andOn('ff.key', db.raw('?', ['breeding']))
    })
    .where('f.is_active', true)
    .where('ff.enabled', true)
    .select('f.id', 'f.name')

  for (const farm of farms) {
    // One farm's problem (bad data, a failing query) must not stop the other farms
    try {
      await sendForFarm(db, farm, { clock, now, dryRun, log, startedAt, summary })
    } catch (err) {
      summary.errors++
      log(`[alerts] ${farm.name}: FAILED, other farms continue: ${err.message || err}`)
    }
  }
  log(`[alerts] done: ${JSON.stringify(summary)}`)
  return summary
}

module.exports = { runBreedingAlerts, dueSendTimes }
