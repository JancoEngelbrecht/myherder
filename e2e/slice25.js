// Slice 25 (Phase 25): breeding alerts.
//  - a heat alert shows on its expected day ("Heat today") and the day after ("Heat: day 2"),
//    and is overdue only from the second day after; a late calving stays, with how late;
//  - Dismiss hides one alert of a cow (her heat), never her other alerts (the preg check),
//    with no signal and on a weak signal, is not undone by a late answer, and reaches
//    MariaDB as that one alert;
//  - an admin who changes a breed's preg check days moves the open cycles' dates in
//    MariaDB, and the device shows the new date after its sync.
// Uses seeded heifers H21-H26 (not in milk, already in the herd count): no seed numbers change.
const { check, drained, waitUntil, indicator } = require('../scripts/weak-signal-check.cjs')
const { newPhone, loginWorker, collector, screenshot } = require('./browser')
const { phoneDate, avoidBoundary } = require('./clock')
const { mustApi } = require('./http')
const { login } = require('./seed')

const HEATS = 'Upcoming Heats'
const CHECKS = 'Preg Checks Due'

const shown = (fn, ms = 8000) => waitUntil(() => fn().catch(() => false), ms, 100)

/** An alert row of one cow in a section of the "All" list, or in Needs Attention. */
const rowOf = (page, section, tag) =>
  page.locator(
    section
      ? `section:has(h3:has-text("${section}")) .alert-row:has(.alert-cow:text-is("${tag}"))`
      : `.attention-row:has(.alert-cow:text-is("${tag}"))`
  )
const badgeOf = (page, section, tag) =>
  rowOf(page, section, tag)
    .locator('.alert-badge')
    .innerText({ timeout: 2000 })
    .catch(() => '')
const present = (page, section, tag) => rowOf(page, section, tag).count()

/** The alerts list, every section opened up (a section shows 5 rows until "Show all"). */
async function openAlerts(page, base) {
  await page.goto(`${base}/breed/notifications`)
  await page.locator('.alert-row').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(500)
  for (const button of await page.locator('.show-more-btn').all()) await button.click()
}

/** Noon on the farm's day `days` from today: the server's UTC date is the same day. */
const noonOn = (days) => `${phoneDate(days)}T10:00:00Z`

async function setup({ base, db, seed }) {
  const token = await login(base, seed.admin)
  const breed = (
    await mustApi(base, '/api/breed-types', {
      method: 'POST',
      token,
      body: {
        name: 'E2E Phase 25',
        heat_cycle_days: 21,
        gestation_days: 279,
        preg_check_days: 25,
        dry_off_days: 60,
      },
    })
  ).json
  const tags = ['H21', 'H22', 'H23', 'H24', 'H25', 'H26']
  const rows = await db.rows(
    `select id, tag_number from animals where farm_id = ? and tag_number in (${tags.map(() => '?')})`,
    [seed.farmId, ...tags]
  )
  const id = Object.fromEntries(rows.map((r) => [r.tag_number, r.id]))
  for (const tag of tags) {
    await mustApi(base, `/api/animals/${id[tag]}`, {
      method: 'PUT',
      token,
      body: { breed_type_id: breed.id },
    })
  }
  const event = async (tag, type, days, extra = {}) =>
    (
      await mustApi(base, '/api/breeding-events', {
        method: 'POST',
        token,
        body: { animal_id: id[tag], event_type: type, event_date: noonOn(days), ...extra },
      })
    ).json
  const events = {
    H21: await event('H21', 'ai_insemination', -22), // heat yesterday: day 2; preg check in 3 days
    H22: await event('H22', 'ai_insemination', -21), // heat today: day 1
    H23: await event('H23', 'ai_insemination', -23), // heat 2 days ago: overdue
    H24: await event('H24', 'preg_check_positive', -250, {
      expected_calving: phoneDate(-45), // a calving 45 days late, nothing logged
      expected_dry_off: phoneDate(-105),
    }),
    H25: await event('H25', 'ai_insemination', -21), // dismissed on a weak signal
    H26: await event('H26', 'ai_insemination', -10), // preg check in 15 days, until the breed changes
  }
  return { token, breed, events }
}

async function alerts(ctx) {
  const { browser, base, db, seed, shotDir } = ctx
  const { token, breed, events } = await setup(ctx)
  const watch = collector(base, 'worker')
  const phone = await newPhone(browser, watch)
  const { page, context, link } = phone
  try {
    await loginWorker(phone, base, seed.worker)

    // 1. The heat window and a late calving, as the device shows them
    await openAlerts(page, base)
    await screenshot(page, shotDir, 'alerts')
    check(
      'alerts: a heat due today says "Heat today"',
      await shown(async () => (await badgeOf(page, HEATS, 'H22')) === 'Heat today'),
      await badgeOf(page, HEATS, 'H22')
    )
    check(
      'alerts: a heat due yesterday is still coming up, "Heat: day 2"',
      (await badgeOf(page, HEATS, 'H21')) === 'Heat: day 2',
      await badgeOf(page, HEATS, 'H21')
    )
    check('alerts: and is not in Needs Attention yet', (await present(page, null, 'H21')) === 0)
    check(
      'alerts: a heat 2 days ago is in Needs Attention',
      (await badgeOf(page, null, 'H23')) === 'Overdue Heat',
      await badgeOf(page, null, 'H23')
    )
    check(
      'alerts: a calving 45 days late stays, and says how late',
      (await badgeOf(page, null, 'H24')) === 'Calving 45 days late',
      await badgeOf(page, null, 'H24')
    )
    check('alerts: H21 has her preg check coming too', (await present(page, CHECKS, 'H21')) === 1)

    // 2. Dismiss her heat with no signal: the heat goes, her preg check stays
    watch.bad = true
    await context.setOffline(true)
    await openAlerts(page, base)
    await rowOf(page, HEATS, 'H21').locator('.btn-sm-dismiss').click()
    const question = await page.locator('.dialog-text').innerText()
    check(
      'offline: the question names the alert and the cow, and says the others stay',
      /Hide the heat alert for H21\? Her other alerts stay\./.test(question),
      question
    )
    await page.locator('.dialog-actions .btn-danger').click()
    check(
      'offline: her heat leaves the list',
      await shown(async () => (await present(page, HEATS, 'H21')) === 0)
    )
    check('offline: her preg check stays', (await present(page, CHECKS, 'H21')) === 1)

    // 3. Dismiss another heat on a weak signal (requests get no answer)
    await context.setOffline(false)
    link.mode = 'hang'
    await page.goto(`${base}/breed`)
    await waitUntil(
      async () => (await indicator(page).catch(() => '')).includes('weak'),
      40_000,
      500
    )
    await openAlerts(page, base)
    await rowOf(page, HEATS, 'H25').locator('.btn-sm-dismiss').click()
    await page.locator('.dialog-actions .btn-danger').click()
    check(
      'weak: the dismissed heat leaves the list at once',
      await shown(async () => (await present(page, HEATS, 'H25')) === 0)
    )
    const queued = await page.evaluate(async () => {
      const { name } = (await indexedDB.databases()).find((d) => d.name?.startsWith('myherder_db_'))
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      try {
        return await new Promise((resolve) => {
          const req = db.transaction('syncQueue').objectStore('syncQueue').getAll()
          req.onsuccess = () => resolve(req.result.filter((e) => e.entityType === 'breedingEvents'))
        })
      } finally {
        db.close()
      }
    })
    check(
      'weak: both dismisses wait in the queue, each with only its heat',
      queued.length === 2 &&
        queued.every((e) => JSON.stringify(e.data.dismissed_alerts) === '["heat"]'),
      JSON.stringify(queued.map((e) => e.data))
    )

    // 4. The answers come back late: the list is read again while they are on their way
    link.restore()
    link.mode = 'slow'
    link.delayMs = 2500
    await page.evaluate(() => localStorage.removeItem('weak_since'))
    await openAlerts(page, base)
    const gone = async () =>
      (await present(page, HEATS, 'H21')) === 0 && (await present(page, HEATS, 'H25')) === 0
    const before = await gone()
    await page.waitForTimeout(4000) // the slow answer has landed
    check(
      'late answer: the dismissed heats stay hidden before and after it',
      before && (await gone())
    )
    link.mode = 'pass'
    watch.bad = false
    check('sync: everything is sent', await drained(page, 150_000))

    // 5. MariaDB has exactly the one alert of each event
    for (const tag of ['H21', 'H25']) {
      const [row] = await db.rows(
        'select dismissed_at, dismissed_alerts from breeding_events where id = ?',
        [events[tag].id]
      )
      check(
        `MariaDB: ${tag} has only her heat dismissed, the event itself is not`,
        !row?.dismissed_at && row?.dismissed_alerts === '["heat"]',
        JSON.stringify(row)
      )
    }
    await openAlerts(page, base)
    check(
      'after the sync: H21’s preg check is still listed, her heat is not',
      (await present(page, CHECKS, 'H21')) === 1 && (await present(page, HEATS, 'H21')) === 0
    )

    // 6. The admin changes the breed's preg check days: open cycles' dates move
    const saved = (
      await mustApi(base, `/api/breed-types/${breed.id}`, {
        method: 'PUT',
        token,
        body: { preg_check_days: 14 },
      })
    ).json
    check(
      'breed change: the answer says how many cows got new dates',
      saved.recalculated_animals >= 5,
      JSON.stringify({ events: saved.recalculated_events, animals: saved.recalculated_animals })
    )
    const [h26] = await db.rows('select expected_preg_check from breeding_events where id = ?', [
      events.H26.id,
    ])
    check(
      'breed change: MariaDB has H26’s preg check 14 days after her service',
      h26?.expected_preg_check === phoneDate(4),
      `${h26?.expected_preg_check} (want ${phoneDate(4)})`
    )
    await page.click('.sync-indicator')
    await page.click('.panel-actions .btn-primary')
    await drained(page, 30_000)
    await page.locator('.sync-panel .btn-close').click()
    await openAlerts(page, base)
    check(
      'breed change: after its sync the device lists H26’s preg check, due in 4 days',
      await shown(async () => (await badgeOf(page, CHECKS, 'H26')) === '4d'),
      await badgeOf(page, CHECKS, 'H26')
    )
    await screenshot(page, shotDir, 'after-breed-change')
  } finally {
    check(
      'alerts: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

async function slice25(ctx) {
  require('fs').mkdirSync(ctx.shotDir, { recursive: true })
  console.log('\n── alerts')
  await avoidBoundary(6 * 60_000, 'alerts')
  try {
    await alerts(ctx)
  } catch (err) {
    check('alerts: ran to the end', false, err.message.split('\n')[0])
  }
}

module.exports = { slice25 }
