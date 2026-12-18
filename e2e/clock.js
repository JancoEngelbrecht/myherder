// The phone's clock (Africa/Johannesburg); the server runs on UTC, so between 22:00 and
// 24:00 UTC "today" differs. Seed and checks use the phone's date.
const ZONE = 'Africa/Johannesburg'
// A new milk session starts at these hours (server/helpers/milkSessions.ts); 0 = new day
const BOUNDARY_HOURS = [0, 9, 12, 18]

const partsOf = (at) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: ZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at)
  const get = (type) => Number(parts.find((p) => p.type === type).value)
  return {
    y: get('year'),
    mo: get('month'),
    d: get('day'),
    h: get('hour'),
    mi: get('minute'),
    s: get('second'),
  }
}

const two = (n) => String(n).padStart(2, '0')

/** 'YYYY-MM-DD' on the phone, `days` days from `at`. */
function phoneDate(days = 0, at = new Date()) {
  const p = partsOf(new Date(at.getTime() + days * 86_400_000))
  return `${p.y}-${two(p.mo)}-${two(p.d)}`
}

/** The session the phone is in now (same rule as the app). */
function phoneSession(at = new Date()) {
  const { h } = partsOf(at)
  if (h < 9) return 'morning'
  if (h < 12) return 'late_morning'
  if (h < 18) return 'afternoon'
  return 'evening'
}

/** ms until the phone's clock reaches the next session start (or midnight). */
function msToBoundary(at = new Date()) {
  const p = partsOf(at)
  const now = ((p.h * 60 + p.mi) * 60 + p.s) * 1000
  const day = 86_400_000
  const next = [...BOUNDARY_HOURS.map((h) => h * 3_600_000), day].find((t) => t > now)
  return next - now
}

/**
 * A scenario that would run across a session change waits until it has passed: a reload
 * after it would open the next session and fail for no reason.
 */
async function avoidBoundary(maxRunMs, label) {
  const left = msToBoundary()
  if (left > maxRunMs) return
  const waitMs = left + 5000
  console.log(`  waiting ${Math.round(waitMs / 1000)} s for a new milk session before: ${label}`)
  await new Promise((r) => setTimeout(r, waitMs))
}

module.exports = { ZONE, phoneDate, phoneSession, avoidBoundary }
