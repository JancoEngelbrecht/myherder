// @ts-nocheck
// ── A farm's breeding alert rules ────────────────────────────────
// One row per farm in breeding_alert_settings; a farm without a row runs on the
// defaults below. Read by the settings route and by the cron sender.
const { ALERT_TYPES, DEFAULT_DAYS_AHEAD } = require('./breedingDueService')

const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7]

function defaultSettings() {
  return {
    enabled: true,
    types: Object.fromEntries(
      // Late heifers are off until an admin switches them on (Phase 34)
      ALERT_TYPES.map((type) => [
        type,
        { enabled: type !== 'heifer_ready', days_ahead: DEFAULT_DAYS_AHEAD[type] },
      ])
    ),
    send_times: ['06:00'],
    send_days: [...ALL_DAYS],
    send_times_changed_at: null,
  }
}

function parseJson(value, fallback) {
  try {
    return value == null ? fallback : JSON.parse(value)
  } catch {
    return fallback
  }
}

/** The farm's rules; stored values laid over the defaults so a new alert type shows up on. */
async function getSettings(db, farmId) {
  const defaults = defaultSettings()
  const row = await db('breeding_alert_settings').where({ farm_id: farmId }).first()
  if (!row) return defaults
  const stored = parseJson(row.types, {})
  return {
    enabled: !!row.enabled,
    types: Object.fromEntries(
      ALERT_TYPES.map((type) => [type, { ...defaults.types[type], ...(stored[type] || {}) }])
    ),
    send_times: parseJson(row.send_times, defaults.send_times),
    send_days: parseJson(row.send_days, defaults.send_days),
    send_times_changed_at: row.send_times_changed_at || null,
  }
}

async function saveSettings(db, farmId, settings) {
  const existing = await db('breeding_alert_settings').where({ farm_id: farmId }).first()
  const now = new Date().toISOString()
  const same = (stored, next) => JSON.stringify(parseJson(stored, null)) === JSON.stringify(next)
  const timesChanged =
    !existing ||
    !same(existing.send_times, settings.send_times) ||
    !same(existing.send_days, settings.send_days)
  const row = {
    farm_id: farmId,
    enabled: settings.enabled,
    types: JSON.stringify(settings.types),
    send_times: JSON.stringify(settings.send_times),
    send_days: JSON.stringify(settings.send_days),
    updated_at: now,
    send_times_changed_at: timesChanged ? now : (existing.send_times_changed_at ?? null),
  }
  await db('breeding_alert_settings').insert(row).onConflict('farm_id').merge()
}

module.exports = { defaultSettings, getSettings, saveSettings }
