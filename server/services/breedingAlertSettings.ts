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
      ALERT_TYPES.map((type) => [type, { enabled: true, days_ahead: DEFAULT_DAYS_AHEAD[type] }])
    ),
    send_times: ['06:00'],
    send_days: [...ALL_DAYS],
    updated_at: null,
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
    updated_at: row.updated_at || null,
  }
}

async function saveSettings(db, farmId, settings) {
  const row = {
    farm_id: farmId,
    enabled: settings.enabled,
    types: JSON.stringify(settings.types),
    send_times: JSON.stringify(settings.send_times),
    send_days: JSON.stringify(settings.send_days),
    updated_at: new Date().toISOString(),
  }
  await db('breeding_alert_settings').insert(row).onConflict('farm_id').merge()
}

module.exports = { defaultSettings, getSettings, saveSettings }
