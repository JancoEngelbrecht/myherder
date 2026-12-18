// Gate D baseline (and the 1-second limit of milk and herd): time until each screen shows
// the phone's data, per network profile, opened the way a farmer meets it: the app has just
// started and still thinks the signal is good. Hanging is measured a second time with the
// weak state already known (what the farmer sits in most of the time).
// Flapping here is not random: every screen is opened twice, once right after the signal
// dropped (the app still thinks it is good) and once right after it came back (the app still
// thinks it is weak: its 2-minute hold is not cleared); the worst counts.
const {
  check,
  saveMilk,
  cardOf,
  litresOf,
  drained,
  timed,
  openFresh,
  waitUntil,
  indicator,
} = require('../scripts/weak-signal-check.cjs')
const { SCREENS } = require('./screens')
const { newPhone, loginAdmin, collector } = require('./browser')
const { PROFILES, startProfile } = require('./profiles')
const { avoidBoundary } = require('./clock')

const CAP_MS = 25_000 // a screen that shows later than this counts as "never"
const WEAK_KNOWN = 'hanging, weak already known'
const FLAPPING = 'flapping (worst of 2)'
const MILKED = { tag: 'C052', litres: 11 }
// Longest one profile takes (flapping: 10 screens, each up to the cap, up to 40 s until the
// app notices, up to the cap again)
const PROFILE_MS = 15 * 60_000

const column = (name) => (name === 'flapping' ? FLAPPING : name)
const worst = (a, b) => (a === null || b === null ? null : Math.max(a, b))
const note = (ms) => (ms === null ? `never (> ${CAP_MS / 1000} s)` : `${ms} ms`)

/** One milking from the phone, so the milk screen has this session's litres to show. */
async function ensureMilking(phone, base) {
  await phone.page.goto(`${base}/milk`)
  await phone.page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
  const now = await litresOf(phone.page, MILKED.tag).catch(() => '')
  if (now === String(MILKED.litres)) return // an earlier profile of this session did it
  await saveMilk(cardOf(phone.page, MILKED.tag), MILKED.litres)
  check(
    'baseline: the milking for the milk screen reached the server',
    await drained(phone.page, 30_000)
  )
}

async function measure(page, base, seed, col, results, { clear }) {
  for (const screen of SCREENS) {
    const url = `${base}${screen.url(seed)}`
    const started = clear
      ? await openFresh(page, url)
      : (await page.goto(url, { waitUntil: 'commit' }), Date.now())
    const weak = (await indicator(page).catch(() => '')).includes('weak') ? 'weak' : 'not weak'
    const ms = await timed(started, () => screen.shown(page, seed), CAP_MS)
    results[screen.name][col] = ms
    console.log(
      `  ${col.padEnd(26)} ${screen.name.padEnd(24)} ${note(ms)}  (${weak} after the open)`
    )
  }
}

/** Waits (under hang) until the app itself noticed the weak signal. */
async function waitWeak(page, base) {
  await page.goto(`${base}/milk`)
  return waitUntil(
    async () => (await indicator(page).catch(() => '')).includes('weak'),
    40_000,
    500
  )
}

/**
 * Each screen right after the signal dropped (app fresh, thinks it is good) and right after
 * it came back (app still weak from the drop: `weak_since` is kept across the open).
 */
async function measureFlapping({ page, link }, base, seed, results) {
  let stillWeak = 0
  for (const screen of SCREENS) {
    const url = `${base}${screen.url(seed)}`
    const both = []
    // Good -> hang: settle in good first, then drop and open at once
    link.restore()
    await page.waitForTimeout(300)
    link.mode = 'hang'
    const dropped = await openFresh(page, url)
    both.push(await timed(dropped, () => screen.shown(page, seed), CAP_MS))
    // Hang -> good: the app has noticed, then the signal returns and the screen opens at once
    const noticed = await waitWeak(page, base)
    link.restore()
    const returned = Date.now()
    await page.goto(url, { waitUntil: 'commit' })
    const weakAtOpen = (await indicator(page).catch(() => '')).includes('weak')
    if (noticed && weakAtOpen) stillWeak++
    both.push(await timed(returned, () => screen.shown(page, seed), CAP_MS))
    results[screen.name][FLAPPING] = worst(both[0], both[1])
    console.log(
      `  ${FLAPPING.padEnd(26)} ${screen.name.padEnd(24)} ${note(both[0])} after good->hang, ${note(both[1])} after hang->good (${weakAtOpen ? 'app still weak' : 'NOT weak'})`
    )
  }
  check(
    'baseline flapping: the app still thought the signal was weak when it came back',
    stillWeak === SCREENS.length,
    `${stillWeak} of ${SCREENS.length} screens`
  )
}

async function onProfile(browser, base, seed, name, results, { flapSeed }) {
  await avoidBoundary(PROFILE_MS, `baseline ${name}`)
  const watch = collector(base)
  const phone = await newPhone(browser, watch)
  try {
    await loginAdmin(phone, base, seed.admin)
    await ensureMilking(phone, base)
    watch.bad = name !== 'good'
    if (name === 'flapping') {
      try {
        await measureFlapping(phone, base, seed, results)
      } finally {
        phone.link.restore()
      }
    } else {
      const profile = await startProfile(phone, name, { seed: flapSeed })
      try {
        await measure(phone.page, base, seed, name, results, { clear: true })
        if (name === 'hanging') {
          // Let the app notice, then open the screens again without forgetting it
          const weak = await waitWeak(phone.page, base)
          check('baseline: the app knows the signal is weak before the second pass', weak)
          await measure(phone.page, base, seed, WEAK_KNOWN, results, { clear: false })
        }
      } finally {
        await profile.stop()
      }
    }
    check(
      `baseline ${name}: no page errors, error answers, CSP violations or foreign requests`,
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
  } finally {
    await phone.context.close()
  }
}

/** Returns { results: { screen: { column: ms|null } }, columns }. */
async function baseline({ browser, base, seed, profiles, flapSeed }) {
  const data = { ...seed, milkedTag: MILKED.tag, milkedLitres: MILKED.litres }
  const results = Object.fromEntries(SCREENS.map((s) => [s.name, {}]))
  const wanted = profiles?.length ? profiles : PROFILES
  console.log(`\nBaseline: profiles ${wanted.join(', ')}`)
  for (const name of wanted) {
    console.log(`\n── ${name}`)
    await onProfile(browser, base, data, name, results, { flapSeed })
  }
  const columns = wanted.flatMap((n) => (n === 'hanging' ? [n, WEAK_KNOWN] : [column(n)]))
  for (const screen of SCREENS.filter((s) => s.limit)) {
    for (const col of columns) {
      const ms = results[screen.name][col]
      check(
        `baseline: ${screen.name} shows in < ${screen.limit} ms on ${col}`,
        ms !== null && ms < screen.limit,
        ms === null ? 'never' : `${ms} ms`
      )
    }
  }
  return { results, columns }
}

module.exports = { baseline, CAP_MS, FLAPPING }
