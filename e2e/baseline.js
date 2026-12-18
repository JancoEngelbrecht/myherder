// Gate D baseline (and the 1-second limit of milk and herd): time until each screen shows
// the phone's data, per network profile, opened the way a farmer meets it: the app has just
// started and still thinks the signal is good. Hanging is measured a second time with the
// weak state already known (what the farmer sits in most of the time).
const {
  check,
  saveMilk,
  cardOf,
  drained,
  timed,
  openFresh,
  waitUntil,
  indicator,
} = require('../scripts/weak-signal-check.cjs')
const { SCREENS } = require('./screens')
const { newPhone, loginAdmin, collector } = require('./browser')
const { PROFILES, startProfile } = require('./profiles')

const CAP_MS = 25_000 // a screen that shows later than this counts as "never"
const WEAK_KNOWN = 'hanging, weak already known'
const MILKED = { tag: 'C052', litres: 11 }

/** One milking from the phone, so the milk screen has today's litres to show. */
async function prepareMilking({ browser, base, seed }) {
  const watch = collector(base)
  const phone = await newPhone(browser, watch)
  try {
    await loginAdmin(phone, base, seed.admin)
    await phone.page.goto(`${base}/milk`)
    await phone.page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
    await saveMilk(cardOf(phone.page, MILKED.tag), MILKED.litres)
    check(
      'baseline: the milking for the milk screen reached the server',
      await drained(phone.page, 30_000)
    )
  } finally {
    await phone.context.close()
  }
  return { ...seed, milkedTag: MILKED.tag, milkedLitres: MILKED.litres }
}

async function measure(page, base, seed, column, results, { clear }) {
  for (const screen of SCREENS) {
    const url = `${base}${screen.url(seed)}`
    const started = clear
      ? await openFresh(page, url)
      : (await page.goto(url, { waitUntil: 'commit' }), Date.now())
    const ms = await timed(started, () => screen.shown(page, seed), CAP_MS)
    results[screen.name][column] = ms
    const note = ms === null ? `never (> ${CAP_MS / 1000} s)` : `${ms} ms`
    console.log(`  ${column.padEnd(26)} ${screen.name.padEnd(24)} ${note}`)
  }
}

async function onProfile(browser, base, seed, name, results, { flapSeed }) {
  const watch = collector(base)
  const phone = await newPhone(browser, watch)
  try {
    await loginAdmin(phone, base, seed.admin)
    watch.bad = name !== 'good'
    const profile = await startProfile(phone, name, { seed: flapSeed })
    try {
      await measure(phone.page, base, seed, name, results, { clear: true })
      if (name === 'hanging') {
        // Let the app notice, then open the screens again without forgetting it
        await phone.page.goto(`${base}/milk`)
        const weak = await waitUntil(
          async () => (await indicator(phone.page)).includes('weak'),
          40_000,
          500
        )
        check('baseline: the app knows the signal is weak before the second pass', weak)
        await measure(phone.page, base, seed, WEAK_KNOWN, results, { clear: false })
      }
    } finally {
      await profile.stop()
    }
    check(
      `baseline ${name}: no page errors, CSP violations or foreign requests`,
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
  } finally {
    await phone.context.close()
  }
}

/** Returns { results: { screen: { profile: ms|null } }, columns }. */
async function baseline({ browser, base, seed, profiles, flapSeed }) {
  const withMilk = await prepareMilking({ browser, base, seed })
  const results = Object.fromEntries(SCREENS.map((s) => [s.name, {}]))
  const wanted = profiles?.length ? profiles : PROFILES
  console.log(`\nBaseline: profiles ${wanted.join(', ')} (flapping seed ${flapSeed})`)
  for (const name of wanted) {
    console.log(`\n── ${name}`)
    await onProfile(browser, base, withMilk, name, results, { flapSeed })
  }
  const columns = wanted.flatMap((n) => (n === 'hanging' ? [n, WEAK_KNOWN] : [n]))
  for (const screen of SCREENS.filter((s) => s.limit)) {
    for (const column of columns) {
      const ms = results[screen.name][column]
      check(
        `baseline: ${screen.name} shows in < ${screen.limit} ms on ${column}`,
        ms !== null && ms < screen.limit,
        ms === null ? 'never' : `${ms} ms`
      )
    }
  }
  return { results, columns }
}

module.exports = { baseline, CAP_MS }
