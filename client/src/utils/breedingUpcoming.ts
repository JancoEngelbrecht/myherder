/**
 * What breeding work is due, worked out on the phone from the cached events and animals:
 * the offline mirror of GET /api/breeding-events/upcoming (server/services/breedingDueService.ts).
 */
import { ALERT_CLEARED_BY, HEAT_WINDOW_DAYS, isAlertDismissed } from '../config/breedingEventTypes'
import { computeLifePhase } from './lifePhase'
import { farmDate, addDays } from './farmTime'

const DAY_MS = 86400000
// The windows GET /api/breeding-events/upcoming uses when the farm never changed them
// (server DEFAULT_DAYS_AHEAD): days ahead per alert type, overdue = days back
const DEFAULT_WINDOWS = {
  heat: 7,
  preg_check: 7,
  dry_off: 14,
  calving: 14,
  overdue: 30,
  heifer_ready: 30, // kept for the settings shape; late heifers have no window
}
export type AlertWindows = Partial<Record<keyof typeof DEFAULT_WINDOWS, number>>
/** Age at which an uncalved heifer that is not confirmed pregnant counts as late (server LATE_HEIFER_MONTHS). */
export const LATE_HEIFER_MONTHS = 18

/**
 * When a heifer born on `dob` turns LATE_HEIFER_MONTHS (calendar months, the day
 * clamped to the month's end) and her age in whole months on `today`.
 * Mirrors the server's lateHeiferDates (breedingDueService.ts, clientParity test).
 */
export function lateHeiferDates(dob: string, today: string) {
  const [y, m, d] = String(dob).slice(0, 10).split('-').map(Number)
  const [ty, tm, td] = String(today).slice(0, 10).split('-').map(Number)
  const total = m - 1 + LATE_HEIFER_MONTHS
  const ly = y + Math.floor(total / 12)
  const lm = (total % 12) + 1
  const ld = Math.min(d, new Date(Date.UTC(ly, lm, 0)).getUTCDate())
  const pad = (n: number) => String(n).padStart(2, '0')
  return {
    late_since: `${ly}-${pad(lm)}-${pad(ld)}`,
    age_months: (ty - y) * 12 + (tm - m) - (td < d ? 1 : 0),
  }
}
/** Whole days from `from` to `to` (both YYYY-MM-DD), as the server's daysBetween. */
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS)

// Alert type raised by each expected-date column (as the server)
const ALERT_COLUMNS = [
  ['heat', 'expected_next_heat'],
  ['preg_check', 'expected_preg_check'],
  ['calving', 'expected_calving'],
  ['dry_off', 'expected_dry_off'],
] as const

/** Keep only the latest row per animal (by the date field), sorted by it — as the server */
function latestPerCow(arr: any[], field: string): any[] {
  const map: Record<string, any> = {}
  for (const e of arr) {
    if (!map[e.animal_id] || e[field] > map[e.animal_id][field]) map[e.animal_id] = e
  }
  return Object.values(map).sort((a, b) => (a[field] || '').localeCompare(b[field] || ''))
}

interface DeriveOptions {
  /** Cached breed types: each breed's ages, for the life phase */
  breedTypes?: any[]
  /** 'cattle' | 'sheep' | … of an animal; animals without species count as cattle */
  speciesCodeFor?: (animal: any) => string | null
  /** Cached alert mutes: every item gets `muted` (phone alerts off, still listed) */
  mutes?: any[]
  /** The farm's own alert windows (its alert settings); the server's defaults when not given */
  windows?: AlertWindows
  /** The farm switched late heifers on (its alert settings); off when not known */
  heifersOn?: boolean
}

// Result key of each alert type, as the server's RESULT_KEY
const LIST_FOR_ALERT = {
  heat: 'heats',
  preg_check: 'pregChecks',
  dry_off: 'dryOffs',
  calving: 'calvings',
  overdue: 'needsAttention',
  heifer_ready: 'heifersReady',
} as const

/** Mark every item muted or not, as the server does (an overdue item honours its own type's mute too). */
function flagMuted(result: Record<string, any[]>, mutes: any[]) {
  const muted = new Set(mutes.map((m) => `${m.animal_id}:${m.event_type}`))
  for (const [type, key] of Object.entries(LIST_FOR_ALERT)) {
    for (const item of result[key]) {
      item.muted =
        muted.has(`${item.animal_id}:${type}`) ||
        (type === 'overdue' && muted.has(`${item.animal_id}:${item.alert_type}`))
    }
  }
}

/**
 * Offline mirror of the server's heifersReady (late heifers): uncalved female cattle
 * LATE_HEIFER_MONTHS or older, not confirmed pregnant (status not pregnant or dry).
 * A recorded service doesn't count. Empty when the farm has them switched off.
 */
function deriveHeifersReady(
  animals: any[],
  today: string,
  { breedTypes = [], speciesCodeFor, heifersOn = false }: DeriveOptions
) {
  if (!heifersOn) return []
  const breedById = new Map(breedTypes.map((b) => [b.id, b]))
  const items: any[] = []
  for (const a of animals) {
    if (a.deleted_at || a.sex !== 'female' || !a.dob) continue
    if (['sold', 'dead', 'pregnant', 'dry'].includes(a.status)) continue
    if (a.life_phase_override && a.life_phase_override !== 'heifer') continue
    const code = (a.species_id && speciesCodeFor ? speciesCodeFor(a) : null) ?? 'cattle'
    if (code !== 'cattle') continue
    const { late_since, age_months } = lateHeiferDates(a.dob, today)
    if (late_since > today) continue
    // Same phase rule as the server and the animal screens: only calves and heifers
    const phase = computeLifePhase(a, breedById.get(a.breed_type_id) ?? null)
    if (phase !== 'calf' && phase !== 'heifer') continue
    items.push({
      id: a.id,
      animal_id: a.id,
      tag_number: a.tag_number,
      animal_name: a.name ?? null,
      animal_status: a.status,
      dob: String(a.dob).slice(0, 10),
      late_since,
      age_months,
      alert_type: 'heifer_ready',
    })
  }
  // Longest late first, as the server
  return items.sort((a, b) => a.late_since.localeCompare(b.late_since))
}

/**
 * Offline mirror of GET /api/breeding-events/upcoming over the cached events and
 * animals: same windows, dismissed alerts left out (the whole event, or that alert
 * type: Phase 25), dry-offs only for pregnant animals, and an alert clears once the
 * animal has a later event of the alert's ALERT_CLEARED_BY set (Phase 20E). A heat
 * stays coming up for HEAT_WINDOW_DAYS (heat_day 1, 2); a late calving has no
 * lookback (until logged, or the animal is sold or dead).
 */
export function deriveUpcoming(
  events: any[],
  animals: any[],
  now = Date.now(),
  options: DeriveOptions = {}
) {
  // The farm's date (Africa/Johannesburg), as the server's /upcoming and the phone alerts use
  const today = farmDate(now)
  const windows = { ...DEFAULT_WINDOWS, ...options.windows }
  const day = (offset: number) => addDays(today, offset)
  const animalById = new Map(animals.filter((a) => !a.deleted_at).map((a) => [a.id, a]))
  const byAnimal: Record<string, any[]> = {}
  for (const e of events) (byAnimal[e.animal_id] ??= []).push(e)

  const replaced = (e: any, alertType: string) => {
    const at = Date.parse(e.event_date)
    const clearedBy = ALERT_CLEARED_BY[alertType]
    // As the server: a positive check replaces calving/dry-off alerts only with its own dates
    const needsOwnDate = alertType === 'calving' || alertType === 'dry_off'
    return byAnimal[e.animal_id].some(
      (o) =>
        o.id !== e.id &&
        clearedBy.includes(o.event_type) &&
        Date.parse(o.event_date) > at &&
        !(needsOwnDate && o.event_type === 'preg_check_positive' && !o.expected_calving)
    )
  }

  const result = {
    heats: [],
    calvings: [],
    pregChecks: [],
    dryOffs: [],
    needsAttention: [],
    heifersReady: deriveHeifersReady(animals, today, options),
  } as {
    heats: any[]
    calvings: any[]
    pregChecks: any[]
    dryOffs: any[]
    needsAttention: any[]
    heifersReady: any[]
  }
  const upcomingKey = {
    heat: 'heats',
    preg_check: 'pregChecks',
    calving: 'calvings',
    dry_off: 'dryOffs',
  }
  const upcomingDays = {
    heat: windows.heat,
    preg_check: windows.preg_check,
    calving: windows.calving,
    dry_off: windows.dry_off,
  }
  const overdueFrom = day(-windows.overdue)
  const yesterday = day(-1)
  const heatFrom = day(-(HEAT_WINDOW_DAYS - 1))

  for (const [alertType, field] of ALERT_COLUMNS) {
    const rows = events
      .filter((e) => {
        const animal = animalById.get(e.animal_id)
        if (!animal || !e[field] || isAlertDismissed(e, alertType)) return false
        if (alertType === 'dry_off' && animal.status !== 'pregnant') return false
        return !replaced(e, alertType)
      })
      .map((e) => {
        const animal = animalById.get(e.animal_id)
        return {
          ...e,
          tag_number: e.tag_number ?? animal.tag_number,
          animal_name: e.animal_name ?? animal.name ?? null,
          animal_status: animal.status,
        }
      })
    const date = (e: any) => String(e[field]).slice(0, 10)
    const ahead = day(upcomingDays[alertType])
    const from = alertType === 'heat' ? heatFrom : today
    const coming = latestPerCow(
      rows.filter((e) => date(e) >= from && date(e) <= ahead),
      field
    )
    result[upcomingKey[alertType]] =
      alertType === 'heat'
        ? coming.map((e) => {
            const late = daysBetween(date(e), today)
            return late >= 0 ? { ...e, heat_day: late + 1 } : e
          })
        : coming
    const overdueTo = alertType === 'heat' ? day(-HEAT_WINDOW_DAYS) : yesterday
    const isOverdue = (e: any) =>
      date(e) <= overdueTo &&
      (alertType === 'calving'
        ? e.animal_status !== 'sold' && e.animal_status !== 'dead'
        : date(e) >= overdueFrom)
    for (const e of latestPerCow(rows.filter(isOverdue), field)) {
      result.needsAttention.push({
        ...e,
        alert_type: alertType,
        alert_date: e[field],
        is_overdue: true,
        days_late: daysBetween(date(e), today),
      })
    }
  }
  result.needsAttention.sort((a, b) =>
    String(a.alert_date ?? '').localeCompare(String(b.alert_date ?? ''))
  )
  flagMuted(result, options.mutes ?? [])
  return result
}
