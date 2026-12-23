// ── Calf milk after calving (Phase 29, plans/usable-milk.md) ─────────
// For 5 days after calving a cow's milk is for her calf. The app advises, the worker
// decides (Calf or Use). Pure functions: the milk screen and the breeding store use them.
import { farmDate, addDays } from './farmTime'
import { DERIVED_SESSIONS } from './milkSession'

/** The calving day is day 1: a calving on the 16th makes the 20th the last calf day. */
export const CALF_MILK_DAYS = 5
/** Births that start a calf milk window (lambing works the same, no extra text). */
export const BIRTH_EVENT_TYPES = ['calving', 'lambing']

export type MilkUse = 'calf' | 'used' | 'withdrawal' | null
export type CalfChoice = 'calf' | 'used'

/** A stored date as YYYY-MM-DD ('' / null → null). */
const dayOf = (v: unknown): string | null => (v ? String(v).slice(0, 10) : null)

/**
 * Which calf day the session's date is (1..5), or null outside the window (also before
 * the calving, or without one). Uses the session's date, not today.
 */
export function calfMilkDay(lastCalving: unknown, recordingDate: string): number | null {
  const calved = dayOf(lastCalving)
  const date = dayOf(recordingDate)
  if (!calved || !date || date < calved) return null
  for (let n = 0; n < CALF_MILK_DAYS; n++) {
    if (addDays(calved, n) === date) return n + 1
  }
  return null
}

const sessionRank = (session: string) => DERIVED_SESSIONS.indexOf(session as any)

/** Milking a was before milking b: date, then morning < late morning < afternoon < evening. */
function isBefore(
  a: { recording_date: string; session: string },
  b: { date: string; session: string }
) {
  const ad = dayOf(a.recording_date) ?? ''
  if (ad !== b.date) return ad < b.date
  return sessionRank(a.session) < sessionRank(b.session)
}

/**
 * Calf or Use for a milking in the window: the cow's newest milking since the calving
 * day, before the one being recorded, with a calf/used choice decides; none = Calf.
 * Milkings without a choice (NULL: recorded before the calving was logged) never count,
 * nor withdrawal milk (no choice was made).
 */
export function defaultMilkUse(opts: {
  calvedOn: unknown
  date: string
  session: string
  history: Array<{ recording_date: string; session: string; milk_use?: string | null }>
}): CalfChoice {
  const calved = dayOf(opts.calvedOn)
  let newest: (typeof opts.history)[number] | null = null
  for (const r of opts.history) {
    if (r.milk_use !== 'calf' && r.milk_use !== 'used') continue
    const d = dayOf(r.recording_date)
    if (!d || !calved || d < calved) continue
    if (!isBefore(r, { date: opts.date, session: opts.session })) continue
    if (!newest || isBefore(newest, { date: d, session: r.session })) newest = r
  }
  return (newest?.milk_use as CalfChoice) ?? 'calf'
}

/** Farm day of the newest calving/lambing among events (null without one). */
export function latestBirthDay(
  events: Array<{ event_type: string; event_date: string }>
): string | null {
  let latest: string | null = null
  for (const e of events) {
    if (!BIRTH_EVENT_TYPES.includes(e.event_type)) continue
    const ms = Date.parse(e.event_date)
    if (Number.isNaN(ms)) continue
    const d = farmDate(ms)
    if (!latest || d > latest) latest = d
  }
  return latest
}

/** milk_discarded follows the use (the server keeps the same rule). */
export const isDiscardingUse = (use: unknown) => use === 'calf' || use === 'withdrawal'
