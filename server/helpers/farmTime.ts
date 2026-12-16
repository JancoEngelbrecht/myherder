// ── Farm-local time ──────────────────────────────────────────────
// Every farm runs on South African time for now (no per-farm timezone yet).
// "Today" for alerts is the farm's date, never the server's UTC date.

const FARM_TIMEZONE = 'Africa/Johannesburg'

const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: FARM_TIMEZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
})

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

interface FarmClock {
  /** YYYY-MM-DD in farm time */
  date: string
  /** HH:MM in farm time */
  time: string
  /** Minutes since farm midnight */
  minutes: number
  /** 1 = Monday … 7 = Sunday */
  weekday: number
  /** Whole seconds until the farm's next midnight */
  secondsToMidnight: number
}

function farmClock(now: Date = new Date()): FarmClock {
  const parts: Record<string, string> = {}
  for (const p of formatter.formatToParts(now)) parts[p.type] = p.value
  const hour = Number(parts.hour)
  const minute = Number(parts.minute)
  const second = Number(parts.second)
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    minutes: hour * 60 + minute,
    weekday: WEEKDAYS.indexOf(parts.weekday) + 1,
    secondsToMidnight: 86400 - (hour * 3600 + minute * 60 + second),
  }
}

/** YYYY-MM-DD shifted by whole days (calendar arithmetic, no timezone involved). */
function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

module.exports = { FARM_TIMEZONE, farmClock, addDays }
