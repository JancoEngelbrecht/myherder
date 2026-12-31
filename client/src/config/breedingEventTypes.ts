// Fixed breeding event workflow types — not configurable.
// Names are resolved via i18n key `breeding.eventTypes.<code>`.
// `species` array defines which species use this event type (null = all species).
// `icon` maps to an AppIcon name (semantic, from iconMap.ts). Keep `emoji` for backward compat.
/**
 * Animal status after an event. Mirrors STATUS_TRANSITIONS in
 * server/helpers/breedingSchemas.ts (server/tests/clientParity.test.ts keeps
 * them equal); the client applies it to the cached animal straight away.
 */
export const STATUS_TRANSITIONS: Readonly<Record<string, string>> = {
  preg_check_positive: 'pregnant',
  calving: 'active',
  lambing: 'active',
  preg_check_negative: 'active',
  abortion: 'active',
  dry_off: 'dry',
}

/**
 * Events that make an uncalved cattle female on Auto a heifer
 * (life_phase_override = 'heifer'). Mirrors HEIFER_EVENTS in
 * server/helpers/breedingSchemas.ts (clientParity test keeps them equal).
 */
export const HEIFER_EVENTS: readonly string[] = [
  'ai_insemination',
  'bull_service',
  'preg_check_positive',
]

/**
 * An alert raised by an event's expected date clears once the animal has a later
 * event of one of these types (offline fallback of /upcoming). Mirrors
 * ALERT_CLEARED_BY in server/helpers/breedingSchemas.ts (clientParity test).
 */
const CYCLE_EVENTS = [
  'ai_insemination',
  'bull_service',
  'ram_service',
  'preg_check_positive',
  'preg_check_negative',
  'calving',
  'lambing',
  'abortion',
]
export const ALERT_CLEARED_BY: Readonly<Record<string, readonly string[]>> = {
  heat: ['heat_observed', ...CYCLE_EVENTS, 'dry_off'],
  preg_check: ['heat_observed', ...CYCLE_EVENTS],
  calving: CYCLE_EVENTS,
  dry_off: [...CYCLE_EVENTS, 'dry_off'],
}

/**
 * Events that end a pregnancy (or show there is none); a service or expected
 * calving from before the latest of these belongs to an earlier cycle. Mirrors
 * PREGNANCY_END_EVENTS in server/helpers/breedingSchemas.ts (clientParity test).
 */
export const PREGNANCY_END_EVENTS: readonly string[] = [
  'calving',
  'lambing',
  'abortion',
  'preg_check_negative',
]

/**
 * Alert types of an event that can be dismissed one by one (Phase 25,
 * `dismissed_alerts`). Mirrors DISMISSABLE_ALERTS in server/helpers/breedingSchemas.ts.
 * @public read by server/tests/clientParity.test.ts, which knip cannot trace
 */
export const DISMISSABLE_ALERTS: readonly string[] = ['heat', 'preg_check', 'calving', 'dry_off']

/**
 * A heat alert stays "coming up" on the expected day and the day after (heat_day 1
 * and 2), overdue from the second day after. Mirrors HEAT_WINDOW_DAYS in
 * server/helpers/breedingSchemas.ts (clientParity test).
 */
export const HEAT_WINDOW_DAYS = 2

/** The event's dismissed alert types (an array, also from an old row that holds JSON text). */
export function dismissedAlerts(event: any): string[] {
  let value = event?.dismissed_alerts
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      value = null
    }
  }
  return Array.isArray(value) ? value : []
}

/**
 * Is this alert of the event hidden? Yes when the whole event was dismissed (old
 * `dismissed_at`) or this alert type was. Server: whereAlertNotDismissed.
 */
export function isAlertDismissed(event: any, alertType: string): boolean {
  return !!event?.dismissed_at || dismissedAlerts(event).includes(alertType)
}

/** Instant of the animal's latest pregnancy-ending event (on or before `beforeMs`), or -Infinity. */
export function lastPregnancyEndMs(events: any[], beforeMs = Infinity): number {
  let last = -Infinity
  for (const e of events) {
    const ms = Date.parse(e.event_date)
    if (PREGNANCY_END_EVENTS.includes(e.event_type) && ms <= beforeMs && ms > last) last = ms
  }
  return last
}

export const BREEDING_EVENT_TYPES = [
  { code: 'heat_observed', emoji: '🔥', icon: 'flame', sort: 0, species: null },
  { code: 'ai_insemination', emoji: '🧬', icon: 'syringe', sort: 1, species: null },
  { code: 'bull_service', emoji: '🐂', icon: 'bull', sort: 2, species: ['cattle'] },
  { code: 'ram_service', emoji: '🐏', icon: 'sheep', sort: 3, species: ['sheep'] },
  { code: 'preg_check_positive', emoji: '✅', icon: 'circle-check', sort: 4, species: null },
  { code: 'preg_check_negative', emoji: '❌', icon: 'circle-x', sort: 5, species: null },
  { code: 'calving', emoji: '🐮', icon: 'baby', sort: 6, species: ['cattle'] },
  { code: 'lambing', emoji: '🐑', icon: 'baby', sort: 7, species: ['sheep'] },
  { code: 'abortion', emoji: '⚠️', icon: 'alert-triangle', sort: 8, species: null },
  { code: 'dry_off', emoji: '🌿', icon: 'leaf', sort: 9, species: ['cattle'] },
]

const byCode = Object.fromEntries(BREEDING_EVENT_TYPES.map((t) => [t.code, t]))

export function getEventType(code) {
  return byCode[code] ?? null
}

/**
 * Returns event types filtered for a given species code.
 * Events with species: null are included for all species.
 * @param {string} speciesCode - e.g. 'cattle', 'sheep'
 * @returns {Array} filtered event types sorted by sort order
 */
export function getEventTypesForSpecies(speciesCode) {
  return BREEDING_EVENT_TYPES.filter(
    (t) => t.species === null || t.species.includes(speciesCode)
  ).sort((a, b) => a.sort - b.sort)
}
