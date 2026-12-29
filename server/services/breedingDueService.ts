// @ts-nocheck
// ── What breeding work is due ────────────────────────────────────
// One query shared by GET /api/breeding-events/upcoming and the push sender
// (cron/breedingAlerts), so the list on screen and the phone alert always agree.
const { addDays } = require('../helpers/farmTime')
const { ALERT_CLEARED_BY, HEAT_WINDOW_DAYS } = require('../helpers/breedingSchemas')
const { computeLifePhase } = require('../helpers/lifePhase')
const { decodeJson } = require('./writes/jsonColumns')

const parseRow = (row) => decodeJson(row, ['heat_signs', 'calving_details', 'dismissed_alerts'])

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
const daysBetween = (from, to) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000)
// A DATE column is 'YYYY-MM-DD' (SQLite, prod dateStrings); a Date if a connection lacks that
const day10 = (value) =>
  value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').slice(0, 10)

/** Alert types an admin can switch on, in display order. */
const ALERT_TYPES = ['heat', 'preg_check', 'dry_off', 'calving', 'overdue', 'heifer_ready']

/** Result key that holds each alert type's items. */
const RESULT_KEY = {
  heat: 'heats',
  preg_check: 'pregChecks',
  dry_off: 'dryOffs',
  calving: 'calvings',
  overdue: 'needsAttention',
  heifer_ready: 'heifersReady',
}

/** Days ahead the in-app list looks (overdue: days back). */
const DEFAULT_DAYS_AHEAD = {
  heat: 7,
  preg_check: 7,
  dry_off: 14,
  calving: 14,
  overdue: 30,
  heifer_ready: 30, // kept for the settings shape; late heifers have no window
}

/** Age at which an uncalved heifer that is not confirmed pregnant counts as late. */
const LATE_HEIFER_MONTHS = 18

/**
 * When a heifer born on `dob` turns LATE_HEIFER_MONTHS (calendar months, the day
 * clamped to the month's end) and her age in whole months on `today`.
 * Mirrored in client/src/utils/breedingUpcoming.ts (clientParity test).
 */
function lateHeiferDates(dob, today) {
  const [y, m, d] = String(dob).slice(0, 10).split('-').map(Number)
  const [ty, tm, td] = String(today).slice(0, 10).split('-').map(Number)
  const total = m - 1 + LATE_HEIFER_MONTHS
  const ly = y + Math.floor(total / 12)
  const lm = (total % 12) + 1
  const ld = Math.min(d, new Date(Date.UTC(ly, lm, 0)).getUTCDate())
  const pad = (n) => String(n).padStart(2, '0')
  return {
    late_since: `${ly}-${pad(lm)}-${pad(ld)}`,
    age_months: (ty - y) * 12 + (tm - m) - (td < d ? 1 : 0),
  }
}

function breedingQuery(db, farmId) {
  return db('breeding_events as be')
    .where('be.farm_id', farmId)
    .join('animals as c', 'be.animal_id', 'c.id')
    .leftJoin('animals as sire', 'be.sire_id', 'sire.id')
    .leftJoin('users as u', 'be.recorded_by', 'u.id')
    .whereNull('c.deleted_at')
    .select(
      'be.*',
      'c.tag_number',
      'c.name as animal_name',
      'c.status as animal_status',
      'sire.tag_number as sire_tag',
      'sire.name as sire_name',
      'u.full_name as recorded_by_name'
    )
}

// An alert from `be` clears once the animal has a later event (event_date >) of
// the alert's clearing set: a heat alert after a positive check, a calving alert
// once the calving is logged, a backfilled old insemination followed by its calving.
function whereNotReplaced(db, q, alertType) {
  return q.whereNotExists(function () {
    this.select(db.raw('1'))
      .from('breeding_events as later')
      .whereRaw('later.farm_id = be.farm_id')
      .whereRaw('later.animal_id = be.animal_id')
      .whereRaw('later.event_date > be.event_date')
      .whereIn('later.event_type', ALERT_CLEARED_BY[alertType])
    // A positive check replaces calving/dry-off alerts only with its own dates
    if (alertType === 'calving' || alertType === 'dry_off') {
      this.where((w) =>
        w
          .whereNot('later.event_type', 'preg_check_positive')
          .orWhereNotNull('later.expected_calving')
      )
    }
  })
}

// This alert of `be` is hidden when the whole event was dismissed (old dismissed_at)
// or this alert type was (Phase 25, dismissed_alerts: JSON text such as ["heat"]).
// LIKE on the quoted type works the same on SQLite and MySQL. Client: isAlertDismissed.
function whereAlertNotDismissed(q, alertType) {
  return q
    .whereNull('be.dismissed_at')
    .where((w) =>
      w
        .whereNull('be.dismissed_alerts')
        .orWhere('be.dismissed_alerts', 'not like', `%"${alertType}"%`)
    )
}

// Keep only the latest event per cow, soonest date first
function latestPerCow(rows, dateField) {
  const map = {}
  for (const row of rows) {
    if (!map[row.animal_id] || row[dateField] > map[row.animal_id][dateField]) {
      map[row.animal_id] = row
    }
  }
  return Object.values(map).sort((a, b) =>
    String(a[dateField] ?? '').localeCompare(String(b[dateField] ?? ''))
  )
}

/**
 * Late heifers (alert type heifer_ready): uncalved female cattle LATE_HEIFER_MONTHS
 * or older that are not confirmed pregnant (status not pregnant or dry). A recorded
 * service doesn't count: only a positive check (status pregnant) or a calving (phase
 * cow) takes her off. Needs a date of birth. No window: everyone that is late is listed.
 */
async function heifersReadyQuery(db, farmId, today) {
  const rows = await db('animals as a')
    .leftJoin('breed_types as bt', 'a.breed_type_id', 'bt.id')
    .leftJoin('species as sp', 'a.species_id', 'sp.id')
    .where('a.farm_id', farmId)
    .whereNull('a.deleted_at')
    .where('a.sex', 'female')
    .whereNotNull('a.dob')
    .whereNotIn('a.status', ['sold', 'dead', 'pregnant', 'dry'])
    .where((w) => w.whereNull('sp.code').orWhere('sp.code', 'cattle'))
    .where((w) => w.whereNull('a.life_phase_override').orWhere('a.life_phase_override', 'heifer'))
    .select(
      'a.id',
      'a.tag_number',
      'a.name',
      'a.dob',
      'a.status',
      'a.life_phase_override',
      'a.sex',
      'bt.heifer_min_months',
      'bt.calf_max_months'
    )

  const items = []
  for (const row of rows) {
    const { late_since, age_months } = lateHeiferDates(row.dob, today)
    if (late_since > today) continue
    // Same phase rule as the animal screens: only calves and heifers (never calved)
    const phase = computeLifePhase(row, row)
    if (phase !== 'calf' && phase !== 'heifer') continue
    items.push({
      id: row.id,
      animal_id: row.id,
      tag_number: row.tag_number,
      animal_name: row.name,
      animal_status: row.status,
      dob: String(row.dob).slice(0, 10),
      late_since,
      age_months,
      alert_type: 'heifer_ready',
    })
  }
  // Longest late first
  return items.sort((a, b) => a.late_since.localeCompare(b.late_since))
}

/**
 * Everything due for a farm, by alert type.
 * @param db        knex instance (the server's, or the cron's own)
 * @param farmId
 * @param opts.today        farm-local date, YYYY-MM-DD
 * @param opts.daysAhead    per alert type (see DEFAULT_DAYS_AHEAD); overdue = days back
 * @param opts.types        only compute these alert types (default all)
 * @returns { heats, calvings, pregChecks, dryOffs, needsAttention, heifersReady }
 */
async function getDueByType(db, farmId, { today, daysAhead = {}, types = ALERT_TYPES }) {
  const days = { ...DEFAULT_DAYS_AHEAD, ...daysAhead }
  const want = new Set(types)
  const yesterday = addDays(today, -1)
  // A heat stays coming up on its expected day and the day after (Phase 25)
  const heatFrom = addDays(today, -(HEAT_WINDOW_DAYS - 1))

  // Upcoming items for one alert type: [today, today + days]; heat from heatFrom
  const upcomingQuery = (dateCol, alertType, extra) => {
    const q = breedingQuery(db, farmId)
      .whereNotNull(`be.${dateCol}`)
      .where(`be.${dateCol}`, '>=', alertType === 'heat' ? heatFrom : today)
      .where(`be.${dateCol}`, '<=', addDays(today, days[alertType]))
      .orderBy(`be.${dateCol}`, 'asc')
    whereAlertNotDismissed(q, alertType)
    whereNotReplaced(db, q, alertType)
    if (extra) extra(q)
    return q
  }
  // Dry-off only applies to pregnant cows that aren't already dry
  const dryOffFilter = (q) => q.where('c.status', 'pregnant')

  // Overdue: [today - days.overdue, yesterday]; a heat only after its window. A late
  // calving has no lookback: it stays until the calving (or abortion, negative check,
  // new service) is logged or the animal is sold or dead.
  const overdueQuery = (dateCol, alertType, extra) => {
    const q = breedingQuery(db, farmId)
      .whereNotNull(`be.${dateCol}`)
      .where(`be.${dateCol}`, '<=', alertType === 'heat' ? addDays(heatFrom, -1) : yesterday)
      .orderBy(`be.${dateCol}`, 'asc')
    if (alertType === 'calving') q.whereNotIn('c.status', ['sold', 'dead'])
    else q.where(`be.${dateCol}`, '>=', addDays(today, -days.overdue))
    whereAlertNotDismissed(q, alertType)
    whereNotReplaced(db, q, alertType)
    if (extra) extra(q)
    return q
  }

  const none = Promise.resolve([])
  const [heats, calvings, pregChecks, dryOffs, ovHeats, ovCalvings, ovPregChecks, ovDryOffs] =
    await Promise.all([
      want.has('heat') ? upcomingQuery('expected_next_heat', 'heat') : none,
      want.has('calving') ? upcomingQuery('expected_calving', 'calving') : none,
      want.has('preg_check') ? upcomingQuery('expected_preg_check', 'preg_check') : none,
      want.has('dry_off') ? upcomingQuery('expected_dry_off', 'dry_off', dryOffFilter) : none,
      want.has('overdue') ? overdueQuery('expected_next_heat', 'heat') : none,
      want.has('overdue') ? overdueQuery('expected_calving', 'calving') : none,
      want.has('overdue') ? overdueQuery('expected_preg_check', 'preg_check') : none,
      want.has('overdue') ? overdueQuery('expected_dry_off', 'dry_off', dryOffFilter) : none,
    ])

  const toOverdueItems = (rows, alertType, dateField) =>
    latestPerCow(rows, dateField).map((row) => ({
      ...parseRow(row),
      alert_type: alertType,
      alert_date: row[dateField],
      is_overdue: true,
      days_late: daysBetween(day10(row[dateField]), today),
    }))

  const needsAttention = [
    ...toOverdueItems(ovHeats, 'heat', 'expected_next_heat'),
    ...toOverdueItems(ovPregChecks, 'preg_check', 'expected_preg_check'),
    ...toOverdueItems(ovCalvings, 'calving', 'expected_calving'),
    ...toOverdueItems(ovDryOffs, 'dry_off', 'expected_dry_off'),
  ].sort((a, b) => String(a.alert_date ?? '').localeCompare(String(b.alert_date ?? '')))

  return {
    // heat_day: 1 on the expected day, 2 the day after (before the window: none)
    heats: latestPerCow(heats, 'expected_next_heat').map((row) => {
      const late = daysBetween(day10(row.expected_next_heat), today)
      return late >= 0 ? { ...parseRow(row), heat_day: late + 1 } : parseRow(row)
    }),
    calvings: latestPerCow(calvings, 'expected_calving').map(parseRow),
    pregChecks: latestPerCow(pregChecks, 'expected_preg_check').map(parseRow),
    dryOffs: latestPerCow(dryOffs, 'expected_dry_off').map(parseRow),
    needsAttention,
    heifersReady: want.has('heifer_ready') ? await heifersReadyQuery(db, farmId, today) : [],
  }
}

/**
 * Expected calvings between two dates, one per cow, from her current pregnancy
 * only (same replacement rule as the calving alert). Confirmed = a positive
 * check on that pregnancy; otherwise she was served but not checked yet.
 * A dismissed alert still counts: dismissing hides a reminder, not a calving.
 * @returns [{ animal_id, expected_calving, confirmed }]
 */
async function getExpectedCalvings(db, farmId, { from, to }) {
  const q = db('breeding_events as be')
    .join('animals as a', 'be.animal_id', 'a.id')
    .where('be.farm_id', farmId)
    .whereNull('a.deleted_at')
    .whereNotIn('a.status', ['sold', 'dead'])
    .whereBetween('be.expected_calving', [from, to])
    .orderBy('be.expected_calving', 'asc')
    .select(
      'be.animal_id',
      'be.event_type',
      'be.expected_calving',
      // A check without its own date leaves the service's date standing
      db('breeding_events as pc')
        .whereRaw('pc.farm_id = be.farm_id')
        .whereRaw('pc.animal_id = be.animal_id')
        .whereRaw('pc.event_date >= be.event_date')
        .where('pc.event_type', 'preg_check_positive')
        .count('*')
        .as('positive_checks')
    )
  whereNotReplaced(db, q, 'calving')

  // Two events at the same moment don't replace each other: the check wins
  const perCow = new Map()
  for (const row of await q) {
    if (perCow.has(row.animal_id) && row.event_type !== 'preg_check_positive') continue
    perCow.set(row.animal_id, {
      animal_id: row.animal_id,
      expected_calving: row.expected_calving,
      confirmed: Number(row.positive_checks) > 0,
    })
  }
  return [...perCow.values()]
}

/** Animal + alert type pairs the farm has muted, as `animalId:type` keys. */
async function loadMuted(db, farmId) {
  const rows = await db('breeding_alert_mutes')
    .where({ farm_id: farmId })
    .select('animal_id', 'event_type')
  return new Set(rows.map((r) => `${r.animal_id}:${r.event_type}`))
}

/** Is this item of the `type` list muted? An overdue item is also hidden by a mute of its own type. */
function isMuted(muted, type, item) {
  if (muted.has(`${item.animal_id}:${type}`)) return true
  return type === 'overdue' && muted.has(`${item.animal_id}:${item.alert_type}`)
}

/** Mark every item `muted: true|false` (phone alerts only: the item stays in the list). */
function flagMuted(due, muted) {
  for (const type of ALERT_TYPES) {
    for (const item of due[RESULT_KEY[type]]) item.muted = isMuted(muted, type, item)
  }
  return due
}

module.exports = {
  getDueByType,
  getExpectedCalvings,
  loadMuted,
  isMuted,
  flagMuted,
  ALERT_TYPES,
  RESULT_KEY,
  DEFAULT_DAYS_AHEAD,
  LATE_HEIFER_MONTHS,
  lateHeiferDates,
}
