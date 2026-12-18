// Gate E: every save made on the phone is on the server exactly once, read from MariaDB.
//  1. the worker records 10 cows under flapping, the network returns: 10 new rows, right
//     litres, date and session, queue empty, no conflicts
//  2. the same cow milked in `morning` and `late_morning` while offline: two rows, each with
//     its own session (MariaDB in non-strict mode stores an unknown session as '' without an
//     error, so SQLite can't prove this)
const {
  check,
  saveMilk,
  cardOf,
  drained,
  idb,
  waitUntil,
  QUEUE_EMPTY_MAX_MS,
} = require('../scripts/weak-signal-check.cjs')
const { newPhone, loginWorker, collector } = require('./browser')
const { startProfile } = require('./profiles')
const { phoneDate, phoneSession, avoidBoundary } = require('./clock')

// A scenario that deliberately breaks the test, to prove it would notice (see prod-e2e.js)
const BREAK = process.env.PROD_E2E_BREAK

const TEN = Array.from({ length: 10 }, (_, i) => [
  `C${String(21 + i).padStart(3, '0')}`,
  20 + i + 0.5,
])
const TWO_SESSIONS = { tag: 'C041', morning: ['08:00', 5], late_morning: ['10:00', 6] }

const ids = async (db) => new Set((await db.rows('select id from milk_records')).map((r) => r.id))

async function newRows(db, before) {
  const rows = await db.rows(
    `select mr.id, a.tag_number, mr.litres, mr.session, mr.recording_date from milk_records mr
     join animals a on a.id = mr.animal_id`
  )
  return rows.filter((r) => !before.has(r.id))
}

/** Test hook: take one new milking out of MariaDB before the check, as if the server had lost it. */
async function breakData(db, rows) {
  if (BREAK !== 'delete-milking' || !rows.length) return rows
  console.log(
    `  PROD_E2E_BREAK=delete-milking: removing the milking of ${rows[0].tag_number} from MariaDB`
  )
  await db.rows('delete from milk_records where id = ?', [rows[0].id])
  return rows.slice(1)
}

// `profileName: 'good'` is a fault injection: nothing gets queued, so the run must fail
async function flappingTen({ browser, base, db, seed, flapSeed, profileName = 'flapping' }) {
  const watch = collector(base, 'worker')
  watch.bad = true
  const phone = await newPhone(browser, watch)
  const { page } = phone
  const before = await ids(db)
  const date = phoneDate()
  const session = phoneSession()
  try {
    await loginWorker(phone, base, seed.worker)
    await page.goto(`${base}/milk`)
    await page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
    let flips = 0
    // Starts hanging, so the first save is held for certain; random 5-20 s stretches after
    const profile = await startProfile(phone, profileName, {
      seed: flapSeed,
      onSwitch: () => flips++,
      firstHang: true,
    })
    let maxQueue = 0
    for (const [tag, litres] of TEN) {
      await saveMilk(cardOf(page, tag), litres)
      maxQueue = Math.max(maxQueue, await idb(page, 'syncQueue'))
      await page.waitForTimeout(3000) // spread over time, so the signal really flaps meanwhile
    }
    await profile.stop()
    check(
      'data truth: saves really went through the queue',
      maxQueue >= 1,
      `longest queue ${maxQueue}`
    )
    check(
      'data truth: the signal flapped while the cows were recorded',
      flips >= 3,
      `${flips} switches, seed ${flapSeed}`
    )
    const sent = await drained(page, QUEUE_EMPTY_MAX_MS)
    check('data truth: after flapping, the queue empties when the network is back', sent)
    const conflicts = await idb(page, 'syncConflicts')
    check('data truth: no clash reported', conflicts === 0, `${conflicts} conflicts`)
    const rows = await breakData(db, await newRows(db, before))
    check(
      'data truth: exactly 10 new milkings on the server',
      rows.length === 10,
      `${rows.length} rows`
    )
    for (const [tag, litres] of TEN) {
      const mine = rows.filter((r) => r.tag_number === tag)
      check(
        `data truth: ${tag} once, ${litres} L, ${date}, ${session}`,
        mine.length === 1 &&
          Number(mine[0].litres) === litres &&
          mine[0].recording_date === date &&
          mine[0].session === session,
        JSON.stringify(mine)
      )
    }
  } finally {
    check(
      'data truth (flapping): no page errors, CSP violations or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await phone.context.close()
  }
}

async function twoSessionsOffline({ browser, base, db, seed }) {
  const watch = collector(base, 'worker')
  watch.bad = true
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  const before = await ids(db)
  const date = phoneDate()
  try {
    await loginWorker(phone, base, seed.worker)
    await page.goto(`${base}/milk`)
    await page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
    await context.setOffline(true)
    for (const name of ['morning', 'late_morning']) {
      const [time, litres] = TWO_SESSIONS[name]
      await page.locator('.time-input').fill(time)
      const shown = await waitUntil(
        async () => (await page.locator('.derived-session-badge').count()) === 1,
        5000,
        100
      )
      if (!shown) throw new Error('session badge missing')
      await saveMilk(cardOf(page, TWO_SESSIONS.tag), litres)
    }
    await context.setOffline(false)
    check(
      'data truth: both offline milkings are sent when the network is back',
      await drained(page, 60_000)
    )
    check('data truth: the queue is empty', (await idb(page, 'syncQueue')) === 0)
    const clashes = await idb(page, 'syncConflicts')
    check('data truth: no clash reported (sessions)', clashes === 0, `${clashes} conflicts`)
    const rows = await breakData(db, await newRows(db, before))
    const mine = rows.filter((r) => r.tag_number === TWO_SESSIONS.tag)
    check('data truth: the same cow has two milkings', mine.length === 2, `${mine.length} rows`)
    for (const name of ['morning', 'late_morning']) {
      const row = mine.find((r) => r.session === name)
      check(
        `data truth: the ${name} milking is ${TWO_SESSIONS[name][1]} L on ${date}`,
        row && Number(row.litres) === TWO_SESSIONS[name][1] && row.recording_date === date,
        JSON.stringify(mine)
      )
    }
  } finally {
    check(
      'data truth (sessions): no page errors, CSP violations or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await phone.context.close()
  }
}

async function dataTruth(ctx) {
  console.log('\n── data truth')
  await avoidBoundary(8 * 60_000, 'data truth: ten cows under flapping')
  await flappingTen(ctx)
  if (ctx.only !== 'flapping') await twoSessionsOffline(ctx)
}

module.exports = { dataTruth }
