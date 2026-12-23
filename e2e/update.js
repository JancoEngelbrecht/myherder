// The update from an earlier version (what the farm runs now) to this one, deployed the way
// the live server is: migrations while the old server still runs, then the new server.
//  A: its signal returns before the app updates: the old app sends to the new server.
//  B: the worst case, the app updates while its work is still unsent.
//  M: a worker who may only record milk: gets the withdrawal warning with the new version.
// Nobody may lose a milking or a treatment, and treatments that were already on the phone
// get all their medicines without a full download.
const {
  check,
  saveMilk,
  cardOf,
  drained,
  idb,
  waitUntil,
} = require('../scripts/weak-signal-check.cjs')
const stack = require('./stack')
const { newPhone, loginWorker, collector } = require('./browser')
const { phoneRows } = require('./slice263')
const { phoneDate, phoneSession, avoidBoundary } = require('./clock')
const { countMessages, messages } = require('./slice264')

const entryOf = (html) => html.match(/assets\/index-[^"]+\.js/)[0]
const running = (page) =>
  page.evaluate(() => [...document.scripts].map((s) => s.src).join(' ')).catch(() => '')
const milkings = (from) =>
  Array.from({ length: 5 }, (_, i) => [`C${String(from + i).padStart(3, '0')}`, from + i / 2])

async function ready(browser, base, login) {
  const watch = collector(base, 'worker')
  watch.bad = true // the network is cut on purpose
  const phone = await newPhone(browser, watch)
  phone.watch = watch
  await countMessages(phone.context)
  watch.allowStatus = [403] // the earlier version asks a milker's phone what it may not see
  phone.pulls = []
  phone.context.on('request', (r) => {
    const url = new URL(r.url())
    if (url.pathname === '/api/sync/pull') phone.pulls.push(url.searchParams.get('full') === '1')
  })
  await loginWorker(phone, base, login)
  await phone.page.goto(`${base}/milk`)
  await phone.page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
  return phone
}

/** Open the form with signal (its lists load), then save without. */
async function treatOffline({ page, context }, base, animalId, names) {
  await page.goto(`${base}/log/treatment?animal_id=${animalId}`)
  for (const [i, name] of names.entries()) {
    if (i) await page.locator('.btn-add-med').click()
    const option = page.locator('.med-select').nth(i).locator('option', { hasText: name }).first()
    await option.waitFor({ state: 'attached', timeout: 10_000 })
    await page
      .locator('.med-select')
      .nth(i)
      .selectOption(await option.getAttribute('value'))
  }
  await context.setOffline(true)
  await page.locator('form button[type="submit"]').click()
  await page.waitForURL((u) => u.pathname !== '/log/treatment', { timeout: 15_000 })
}

async function verify(db, name, list, animalId, { date, session }) {
  let good = 0
  for (const [tag, litres] of list) {
    const rows = await db.rows(
      `select mr.litres, mr.session from milk_records mr join animals a on a.id = mr.animal_id
       where a.tag_number = ? and mr.recording_date = ?`,
      [tag, date]
    )
    if (rows.length === 1 && Number(rows[0].litres) === litres && rows[0].session === session)
      good++
    else console.log(`  ${tag} ${litres} L:`, JSON.stringify(rows))
  }
  check(`${name}: every milking is in MariaDB once`, good === list.length, `${good}/${list.length}`)
  if (!animalId) return
  const treatments = await db.rows(
    `select t.id, count(tm.id) as meds from treatments t
     join treatment_medications tm on tm.treatment_id = t.id where t.animal_id = ? group by t.id`,
    [animalId]
  )
  check(
    `${name}: the treatment is in MariaDB once, with both medicines`,
    treatments.length === 1 && Number(treatments[0].meds) === 2,
    JSON.stringify(treatments)
  )
}

/** Wait until the new version is downloaded, then move to another screen: that applies it. */
async function takeUpdate({ page, watch }, entry) {
  const waiting = await waitUntil(
    () =>
      page
        .evaluate(async () => {
          const reg = await navigator.serviceWorker.getRegistration()
          await reg.update().catch(() => {})
          return !!reg.waiting
        })
        .catch(() => false),
    90_000,
    2000
  )
  if (!waiting && !(await running(page)).includes(entry)) return false
  await page.waitForTimeout(1500)
  // The app reloads itself to update, which cancels what was loading
  watch.leaving = true
  await page
    .locator('.bottom-nav a[href="/"], nav a[href="/"]')
    .first()
    .click()
    .catch(() => {})
  const updated = await waitUntil(async () => (await running(page)).includes(entry), 60_000, 500)
  await page.waitForTimeout(1000)
  watch.leaving = false
  watch.allowStatus = [] // this version asks for nothing it may not see
  return updated
}

async function updateTest({ browser, base, db, seed, dist, waitForApp }) {
  await avoidBoundary(15 * 60_000, 'the update test')
  const when = { date: phoneDate(), session: phoneSession() }
  const oldEntry = entryOf(await (await fetch(`${base}/`)).text())
  const [milkA, milkB, milkM] = [milkings(21), milkings(41), milkings(61)]
  const [cowA, cowB] = [seed.idOf.C033, seed.idOf.C034]

  const a = await ready(browser, base, seed.worker)
  const b = await ready(browser, base, seed.worker)
  const m = await ready(browser, base, seed.milker)
  const phones = { A: a, B: b, M: m }
  try {
    // Known before the update: the old version keeps one medicine of a treatment
    const known = async (phone) => {
      const row = await phoneRows(phone.page, 'treatments', seed.twoMeds.id)
      return (row?.medications ?? []).map((x) => x.medication_name).sort()
    }
    const both = [...seed.twoMeds.names].sort().join()
    check(
      'before: the treatment is on phone A',
      !!(await phoneRows(a.page, 'treatments', seed.twoMeds.id))
    )
    // Live versions from 26.3 on already keep every medicine, and migration 050 already ran
    const oldKeepsBoth = (await known(a)).join() === both
    if (oldKeepsBoth) console.log('  the earlier version already keeps every medicine')
    else check('before: without its second medicine', true)
    // Live versions from 26.4 on say it themselves (once per worker per farm)
    if ((await messages(a.page)).length) {
      console.log('  the earlier version already says the device is ready')
    } else check('before: the earlier version never says the device is ready', true)

    for (const [name, phone, list, cow] of [
      ['A', a, milkA, cowA],
      ['B', b, milkB, cowB],
      ['M', m, milkM, null],
    ]) {
      check(
        `${name}: starts on the earlier version`,
        (await running(phone.page)).includes(oldEntry)
      )
      if (cow) await treatOffline(phone, base, cow, seed.twoMeds.names)
      await phone.context.setOffline(true)
      await phone.page.goto(`${base}/milk`)
      await phone.page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
      for (const [tag, litres] of list) await saveMilk(cardOf(phone.page, tag), litres)
      // Phase 25: B also dismisses an overdue alert on the earlier version (whichever way it does)
      if (name === 'B') {
        await phone.page.goto(`${base}/breed/notifications`)
        await phone.page
          .locator('.attention-row .btn-sm-dismiss')
          .first()
          .click({ timeout: 30_000 })
        await phone.page.locator('.dialog-actions button').first().click()
        await waitUntil(
          async () =>
            (await phoneRows(phone.page, 'syncQueue')).some(
              (e) => e.entityType === 'breedingEvents'
            ),
          10_000
        )
        phone.dismissedId = (await phoneRows(phone.page, 'syncQueue')).find(
          (e) => e.entityType === 'breedingEvents'
        )?.id
      }
      phone.unsent = list.length + (cow ? 1 : 0) + (phone.dismissedId ? 1 : 0)
      const queue = await idb(phone.page, 'syncQueue')
      check(
        `${name}: ${phone.unsent} changes unsent on the phone`,
        queue === phone.unsent,
        String(queue)
      )
    }

    console.log('Deploying this version ...')
    const stamp = async () =>
      Object.fromEntries((await db.rows('select * from treatments')).map((r) => [r.id, r]))
    const rowsBefore = await stamp()
    stack.prepareBuild({ dist })
    stack.update()
    await waitForApp(base)
    const entry = entryOf(await (await fetch(`${base}/`)).text())
    check('the new version is served', entry !== oldEntry, entry)
    const rowsAfter = await stamp()
    const changed = Object.keys(rowsBefore).filter(
      (id) => String(rowsBefore[id].updated_at) !== String(rowsAfter[id]?.updated_at)
    )
    check(
      oldKeepsBoth
        ? 'no treatment row changed (no migration left to run)'
        : 'the migration touched only the treatment with two medicines',
      changed.join() === (oldKeepsBoth ? '' : seed.twoMeds.id),
      `${changed.length} rows`
    )

    for (const phone of Object.values(phones)) phone.pulls.length = 0

    // A: the earlier app against the new server
    await a.context.setOffline(false)
    check('A: the earlier app sends everything to the new server', await drained(a.page, 180_000))
    check('A: while still on the earlier version', (await running(a.page)).includes(oldEntry))
    await verify(db, 'A', milkA, cowA, when)
    check('A: then takes the new version', await takeUpdate(a, entry))

    // B: no answer from the API, the app files do get through
    b.link.mode = 'hang'
    await b.context.setOffline(false)
    check('B: takes the new version before it could send', await takeUpdate(b, entry))
    const kept = await idb(b.page, 'syncQueue')
    check('B: all its unsent changes survived the update', kept === b.unsent, `${kept}/${b.unsent}`)
    await b.page.close()
    b.page = await b.context.newPage()
    await b.page.goto(`${base}/milk`)
    await b.page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
    const still = await idb(b.page, 'syncQueue')
    check('B: and closing and opening the app', still === b.unsent, `${still}/${b.unsent}`)
    b.link.restore()
    check('B: everything is sent when the signal returns', await drained(b.page, 240_000))
    await verify(db, 'B', milkB, cowB, when)
    // Before Phase 25 the earlier version dismissed the whole event (dismissed_at);
    // from Phase 25 (live since cd478d3d) it dismisses one alert (dismissed_alerts)
    const [dismissed] = await db.rows(
      'select dismissed_at, dismissed_alerts from breeding_events where id = ?',
      [b.dismissedId ?? '']
    )
    const alerts = String(dismissed?.dismissed_alerts ?? '')
    check(
      'B: the alert dismissed on the earlier version is dismissed in MariaDB',
      !!dismissed?.dismissed_at || (alerts !== '' && alerts !== '[]' && alerts !== 'null'),
      b.dismissedId ?? 'no dismiss queued'
    )

    for (const [name, phone] of [
      ['A', a],
      ['B', b],
    ]) {
      check(
        `${name}: the treatment that was already there has both medicines now`,
        await waitUntil(async () => (await known(phone)).join() === both, 120_000, 1000)
      )
      check(
        `${name}: without a full download`,
        phone.pulls.length > 0 && !phone.pulls.includes(true),
        `${phone.pulls.length} pulls`
      )
    }

    // M
    await m.context.setOffline(false)
    check('M: everything is sent', await drained(m.page, 180_000))
    await verify(db, 'M', milkM, null, when)
    check('M: takes the new version', await takeUpdate(m, entry))
    check(
      'M: the withdrawal list arrives soon after the app opened, on any screen',
      await waitUntil(
        async () => (await phoneRows(m.page, 'syncMeta', 'milkWithdrawals')) !== null,
        20_000,
        500
      )
    )
    await m.context.setOffline(true)
    await m.page.goto(`${base}/milk`)
    check(
      'M: the cow on withdrawal shows the warning, also without signal',
      await waitUntil(
        async () =>
          (await cardOf(m.page, seed.withdrawalTag).locator('.withdrawal-banner').count()) === 1,
        10_000
      )
    )

    // A and M kept their tab through the update: the message came once, never with the banner
    for (const [name, phone] of [
      ['A', a],
      ['M', m],
    ]) {
      await waitUntil(async () => (await messages(phone.page)).length > 0, 30_000, 1000)
      const seen = await messages(phone.page)
      check(
        `${name}: says once after the update that the device is ready`,
        seen.length === 1,
        `${seen.length}`
      )
      check(
        `${name}: never together with the Update banner`,
        seen.every((x) => !x.banner && x.app && x.pulled),
        JSON.stringify(seen)
      )
    }

    for (const [name, phone] of Object.entries(phones)) {
      check(`${name}: no clashes`, (await idb(phone.page, 'syncConflicts')) === 0)
      check(
        `${name}: no page errors, error answers or foreign requests`,
        phone.watch.problems.length === 0,
        phone.watch.problems.join(' | ')
      )
    }
  } finally {
    for (const phone of Object.values(phones)) await phone.context.close().catch(() => {})
  }
}

module.exports = { updateTest }
