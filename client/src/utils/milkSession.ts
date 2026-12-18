// In the order of the day; the server's copy is server/helpers/milkSessions.ts
export const DERIVED_SESSIONS = ['morning', 'late_morning', 'afternoon', 'evening'] as const
export type DerivedSession = (typeof DERIVED_SESSIONS)[number]

/**
 * Derive a milk session bucket from a `HH:MM` time string.
 *
 *   00:00–08:59 → morning
 *   09:00–11:59 → late_morning
 *   12:00–17:59 → afternoon
 *   18:00–23:59 → evening
 *
 * Malformed or empty input falls back to `'morning'` so callers never get
 * an invalid session value that would be rejected by the backend Joi schema.
 */
export function deriveSession(timeStr: string | null | undefined): DerivedSession {
  if (!timeStr || !/^\d{2}:\d{2}/.test(timeStr)) return 'morning'
  const h = Number(timeStr.slice(0, 2))
  if (!Number.isFinite(h) || h < 0 || h > 23) return 'morning'
  if (h < 9) return 'morning'
  if (h < 12) return 'late_morning'
  if (h < 18) return 'afternoon'
  return 'evening'
}
