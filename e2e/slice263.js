// Slice 26.3: the other screens show the phone's data first. What that must never cost:
//  - a worker who may only record milk sees, asks for and receives nothing else, but does
//    get the withdrawal warning, on every network;
//  - a change made here is not undone on screen by an older answer, and reaches MariaDB once.
const {
  check,
  saveMilk,
  cardOf,
  drained,
  waitUntil,
  indicator,
} = require('../scripts/weak-signal-check.cjs')
const { newPhone, loginAdmin, loginWorker, collector, screenshot } = require('./browser')
const { phoneDate, avoidBoundary } = require('./clock')

/** One row (or all rows) of a table of the app's IndexedDB. */
function phoneRows(page, store, key) {
  return page.evaluate(
    async ({ store, key }) => {
      const { name } = (await indexedDB.databases()).find((d) => d.name?.startsWith('myherder_db_'))
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      try {
        return await new Promise((resolve, reject) => {
          const table = db.transaction(store).objectStore(store)
          const req = key ? table.get(key) : table.getAll()
          req.onsuccess = () => resolve(req.result ?? null)
          req.onerror = () => reject(req.error)
        })
      } finally {
        db.close()
      }
    },
    { store, key }
  )
}

const shown = (fn, ms = 5000) => waitUntil(() => fn().catch(() => false), ms, 50)
const count = (page, selector) => page.locator(selector).count()
const bodyText = (page) => page.locator('body').innerText()

/** Hang, and wait until the app itself calls the signal weak. */
async function goWeak({ page, link }, base) {
  link.mode = 'hang'
  await page.goto(`${base}/milk`)
  return waitUntil(
    async () => (await indicator(page).catch(() => '')).includes('weak'),
    40_000,
    500
  )
}

// ── The worker who may only record milk ──────────────────────────

/** Everything the server sends this phone, to look through afterwards. */
function listen(context) {
  const answers = []
  context.on('response', async (r) => {
    const url = new URL(r.url())
    if (!url.pathname.startsWith('/api/')) return
    const json = await r.json().catch(() => null)
    answers.push({ path: url.pathname, status: r.status(), json })
  })
  return answers
}

async function milker({ browser, base, db, seed, shotDir }) {
  const watch = collector(base, 'worker')
  const phone = await newPhone(browser, watch)
  const { page, context, link } = phone
  try {
    // A shared phone: another worker's data stays on it, because a milking was not sent yet
    await loginWorker(phone, base, seed.worker)
    await page.goto(`${base}/milk`)
    await page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
    watch.bad = true
    await context.setOffline(true)
    await saveMilk(cardOf(page, 'C060'), 9.5)
    await page.goto(`${base}/profile`)
    await page.locator('.logout-item').click()
    await page.locator('.dialog .btn-danger').click()
    await page.waitForURL((u) => u.pathname.startsWith('/login'), { timeout: 20_000 })
    await context.setOffline(false)
    await page.waitForTimeout(500)
    watch.bad = false

    const answers = listen(context)
    await loginWorker(phone, base, seed.milker)
    // The first sync as this worker (the phone already had one, so login does not wait for it)
    await waitUntil(() => answers.some((a) => a.path === '/api/sync/pull' && a.json), 60_000)
    const left = (await phoneRows(page, 'treatments')).length
    check('milker: the other worker’s treatments are still on this phone', left > 0, `${left} rows`)

    const closed = [
      '/withdrawal',
      '/health-issues',
      '/breed',
      '/breed/notifications',
      '/breed/events',
      `/animals/${seed.treatedId}/treatments`,
      `/animals/${seed.treatedId}/issues`,
      `/animals/${seed.treatedId}/repro`,
      `/treatments/${seed.twoMeds.id}`,
    ]
    for (const network of ['good', 'hanging', 'offline']) {
      const name = `milker, ${network}`
      watch.bad = network !== 'good'
      await page.evaluate(() => localStorage.removeItem('weak_since'))
      if (network === 'hanging') link.mode = 'hang'
      if (network === 'offline') {
        link.restore()
        await context.setOffline(true)
      }

      await page.goto(`${base}/`)
      await page.locator('.greeting-text strong').waitFor({ timeout: 10_000 })
      await page.waitForTimeout(1000)
      check(
        `${name}: the dashboard shows no issue, withdrawal or herd numbers`,
        (await count(page, '[data-issue-count], [data-withdrawal-count], [data-herd-total]')) === 0
      )

      const opened = Date.now()
      await page.goto(`${base}/milk`)
      const warned = await shown(
        async () =>
          (await count(page, '.withdrawal-banner')) === 1 &&
          (await cardOf(page, seed.withdrawalTag).locator('.withdrawal-banner').count()) === 1,
        10_000
      )
      check(
        `${name}: the cow on withdrawal, and only she, shows the warning`,
        warned,
        `${Date.now() - opened} ms`
      )
      await screenshot(page, shotDir, `milker-${network}`)

      await page.goto(`${base}/milk/history`)
      check(
        `${name}: milk history lists a page of records`,
        await shown(async () => (await count(page, '.milk-record-card')) === 20, 10_000)
      )
      check(`${name}: no error on milk history`, (await count(page, '.error-state')) === 0)

      await page.goto(`${base}/animals/${seed.treatedId}`)
      await shown(async () => (await count(page, '.animal-hero-tag')) === 1, 10_000)
      await page.waitForTimeout(500)
      const detail = await bodyText(page)
      check(
        `${name}: her page shows no medicine`,
        !seed.allMeds.some((m) => detail.includes(m)),
        seed.allMeds.filter((m) => detail.includes(m)).join(', ')
      )

      for (const url of closed) {
        await page.goto(`${base}${url}`)
        const away = await shown(async () => new URL(page.url()).pathname !== url)
        const errors = await count(page, '.error-state, .toast-error')
        check(
          `${name}: ${url.replace(/[0-9a-f-]{36}/, ':id')} is closed, without a message`,
          away && !errors
        )
      }
    }

    // Her milk is saved without signal, with the warning on screen; the server discards it
    await page.goto(`${base}/milk`)
    await saveMilk(cardOf(page, seed.withdrawalTag), 7.5)
    await context.setOffline(false)
    await page.evaluate(() => localStorage.removeItem('weak_since'))
    await page.goto(`${base}/milk`)
    const mine = async () =>
      db.rows(
        `select mr.litres, mr.milk_discarded from milk_records mr join animals a on a.id = mr.animal_id
         join users u on u.id = mr.recorded_by
         where a.tag_number = ? and mr.recording_date = ? and u.username = ?`,
        [seed.withdrawalTag, phoneDate(), seed.milker.username]
      )
    await waitUntil(async () => (await mine()).length > 0, 150_000, 1000)
    const rows = await mine()
    check(
      'milker: her milk is in MariaDB once, marked as discarded',
      rows.length === 1 && Number(rows[0].litres) === 7.5 && Number(rows[0].milk_discarded) === 1,
      JSON.stringify(rows)
    )

    const refused = answers.filter((a) => a.status === 403)
    check('milker: no request was refused', refused.length === 0, refused.map((a) => a.path).join())
    const pulls = answers.filter((a) => a.path === '/api/sync/pull' && a.json)
    check(
      'milker: the sync brought no treatments, issues or breeding events',
      pulls.length > 0 &&
        pulls.every((p) => !p.json.treatments && !p.json.healthIssues && !p.json.breedingEvents),
      `${pulls.length} pulls`
    )
    const lists = answers
      .filter((a) => a.path === '/api/milk-records/withdrawals' && a.json)
      .map((a) => a.json)
      .concat(pulls.map((p) => p.json.milkWithdrawals))
    check(
      'milker: the withdrawal lists hold a cow and a date, nothing more',
      lists.length > 0 &&
        lists.every((l) =>
          l.every((w) => Object.keys(w).sort().join() === 'animal_id,withdrawal_end_milk')
        ),
      `${lists.length} lists`
    )
  } finally {
    check(
      'milker: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await phone.context.close()
  }
}

// ── Changes made while the signal is weak ────────────────────────

async function changes({ browser, base, db, seed, shotDir }) {
  const watch = collector(base)
  watch.bad = true
  const phone = await newPhone(browser, watch)
  const { page, link, context } = phone
  try {
    await loginAdmin(phone, base, seed.admin)
    check('changes: the app knows the signal is weak', await goWeak(phone, base))

    // 1. A treatment with two medicines
    const tag = 'C030'
    const before = (await db.rows('select id from treatments')).length
    await page.goto(`${base}/log/treatment?animal_id=${seed.idOf[tag]}`)
    for (const [i, name] of seed.twoMeds.names.entries()) {
      if (i) await page.locator('.btn-add-med').click()
      const select = page.locator('.med-select').nth(i)
      await shown(async () => (await select.locator('option', { hasText: name }).count()) > 0)
      const value = await select.locator('option', { hasText: name }).first().getAttribute('value')
      await select.selectOption(value)
    }
    await page.locator('form button[type="submit"]').click()
    await page.waitForURL((u) => u.pathname !== '/log/treatment', { timeout: 10_000 })
    await page.goto(`${base}/withdrawal`)
    const listed = () =>
      shown(
        async () => (await count(page, `.withdrawal-card:has(.tag-number:text-is("${tag}"))`)) === 1
      )
    check('changes: the treated cow is on the withdrawal list at once', await listed())
    const flagged = () =>
      shown(async () => (await cardOf(page, tag).locator('.withdrawal-banner').count()) === 1)
    await page.goto(`${base}/milk`)
    check('changes: and the milk screen warns about her', await flagged())

    // 2. An issue marked as treated
    const [issue] = (await phoneRows(page, 'healthIssues')).filter((i) => i.status === 'open')
    await page.goto(`${base}/issues/${issue.id}`)
    await page.locator('.actions-section .btn-secondary.action-btn').first().click()
    const treating = () => shown(async () => (await count(page, '.issue-status-treating')) >= 1)
    check('changes: the issue shows as being treated', await treating())

    // 3. An alert dismissed
    await page.goto(`${base}/breed/notifications`)
    await page.locator('.attention-row').first().waitFor({ timeout: 10_000 })
    const alerts = await count(page, '.attention-row')
    await page.locator('.attention-row .btn-sm-dismiss').first().click()
    await page.locator('.dialog-actions button').first().click()
    const dismissed = () => shown(async () => (await count(page, '.attention-row')) === alerts - 1)
    check('changes: the dismissed alert leaves the list', await dismissed(), `${alerts} before`)
    const queued = (await phoneRows(page, 'syncQueue')).filter(
      (e) => e.entityType === 'breedingEvents'
    )

    // 4. A milking deleted from the history
    await page.goto(`${base}/milk/history`)
    const first = page.locator('.milk-record-card').first()
    await first.waitFor({ timeout: 10_000 })
    const cardText = await first.innerText()
    await first.locator('.delete-btn').click()
    await page.locator('.dialog .btn-danger').click()
    // Until the delete is sent the server's page still counts it: one card fewer is right then
    const gone = (cards = 20) =>
      shown(async () => {
        const texts = await page.locator('.milk-record-card').allInnerTexts()
        return texts.length >= cards && !texts.includes(cardText)
      })
    check('changes: the deleted milking leaves the history, the page fills up again', await gone())
    const deletedId = (await phoneRows(page, 'syncQueue')).find(
      (e) => e.entityType === 'milkRecords' && e.action === 'delete'
    )?.id

    // The answers come back, late: every screen is read again while they are on their way
    link.restore()
    link.mode = 'slow'
    link.delayMs = 2500
    for (const [what, url, ok] of [
      ['the withdrawal list', '/withdrawal', listed],
      ['the issue', `/issues/${issue.id}`, treating],
      ['the alerts', '/breed/notifications', dismissed],
      ['the milk history', '/milk/history', () => gone(19)],
    ]) {
      await page.evaluate(() => localStorage.removeItem('weak_since'))
      await page.goto(`${base}${url}`)
      const now = await ok()
      await page.waitForTimeout(4000) // the slow answer has landed
      check(
        `changes: ${what} keeps the change before and after the server answers`,
        now && (await ok())
      )
    }
    link.mode = 'pass'
    check('changes: everything is sent', await drained(page, 150_000))
    for (const [what, url, ok] of [
      ['the withdrawal list', '/withdrawal', listed],
      ['the issue', `/issues/${issue.id}`, treating],
      ['the alerts', '/breed/notifications', dismissed],
      ['the milk history', '/milk/history', gone],
    ]) {
      await page.goto(`${base}${url}`)
      await page.waitForTimeout(1500)
      check(`changes: ${what} still has it after the sync`, await ok())
    }

    const treatments = await db.rows(
      `select t.id, count(tm.id) as meds from treatments t join treatment_medications tm on tm.treatment_id = t.id
       where t.animal_id = ? group by t.id`,
      [seed.idOf[tag]]
    )
    const after = (await db.rows('select id from treatments')).length
    check(
      'changes: MariaDB has the treatment once, with both medicines',
      treatments.length === 1 && Number(treatments[0].meds) === 2 && after === before + 1,
      JSON.stringify(treatments)
    )
    const [dbIssue] = await db.rows('select status from health_issues where id = ?', [issue.id])
    check('changes: MariaDB has the issue as treating', dbIssue?.status === 'treating')
    const [event] = await db.rows(
      'select dismissed_at, dismissed_alerts from breeding_events where id = ?',
      [queued[0]?.id ?? '']
    )
    // Phase 25: one alert of the event (dismissed_alerts); an old build hides all of them
    check(
      'changes: MariaDB has the alert dismissed',
      !!event?.dismissed_at || JSON.parse(event?.dismissed_alerts || '[]').length === 1,
      JSON.stringify(event)
    )
    check(
      'changes: the milking is gone from MariaDB',
      !!deletedId &&
        (await db.rows('select id from milk_records where id = ?', [deletedId])).length === 0
    )

    // What the screens must show from here on (the baseline runs on the same data)
    seed.withdrawalCount += 1
    seed.openIssues -= 1

    // 5. Both medicines without any signal, right after the app was started
    await context.setOffline(true)
    for (const [what, url] of [
      ['her treatment list', `/animals/${seed.twoMeds.animalId}/treatments`],
      ['the treatment', `/treatments/${seed.twoMeds.id}`],
    ]) {
      await page.goto(`${base}${url}`)
      const both = await shown(async () => {
        const text = await page.locator('.page-content').innerText()
        return seed.twoMeds.names.every((n) => text.includes(n))
      })
      check(`changes: offline, ${what} shows both medicines`, both)
    }
    await screenshot(page, shotDir, 'two-medicines-offline')
    await page.goto(`${base}/issues/${issue.id}`)
    check('changes: offline, an issue opens after a restart of the app', await treating())
  } finally {
    check(
      'changes: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await phone.context.close()
  }
}

async function slice263(ctx) {
  require('fs').mkdirSync(ctx.shotDir, { recursive: true })
  for (const [name, scenario] of Object.entries({ milker, changes })) {
    console.log(`\n── ${name}`)
    await avoidBoundary(8 * 60_000, name)
    try {
      await scenario(ctx)
    } catch (err) {
      check(`${name}: ran to the end`, false, err.message.split('\n')[0])
    }
  }
}

module.exports = { slice263, phoneRows }
