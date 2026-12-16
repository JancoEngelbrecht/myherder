// Farm-local calendar date (Africa/Johannesburg), mirroring server/helpers/farmTime.ts
// (server/tests/clientParity.test.ts keeps them identical). The offline alert lists
// must call a day "today" exactly when the server and the phone alerts do.
const FARM_TIMEZONE = 'Africa/Johannesburg'

const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: FARM_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** YYYY-MM-DD in farm time */
export function farmDate(now: number | Date = Date.now()): string {
  const parts: Record<string, string> = {}
  for (const p of dateFormatter.formatToParts(now)) parts[p.type] = p.value
  return `${parts.year}-${parts.month}-${parts.day}`
}

/** YYYY-MM-DD shifted by whole days (calendar arithmetic, no timezone involved). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}
