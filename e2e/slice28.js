// Slice 28 (Phase 28): edit health issues and treatments.
//  - an admin changes a finished treatment's medicine on the device: MariaDB has the new
//    medicine and withdrawal end, and the milk recorded in the new window is discarded; the
//    detail says how many milkings that was;
//  - deleting a health issue with a treatment removes both (tombstones for other devices);
//    the delete question names the treatment;
//  - a group edit without signal is queued as one update per animal, the total cost split;
//    once the signal is back MariaDB has every row changed and the costs add up;
//  - an unsent edit whose treatment the server changed meanwhile (a medicine's withdrawal
//    made longer) becomes a visible conflict on the device, with the edit kept, not lost.
// Uses seeded cows C070-C074 (30 days of milk, no treatment, no issue). Leaves the seed as
// found: slice keys "25", "27", "28" run before "26.x".
const { check, drained, idb, waitUntil } = require('../scripts/weak-signal-check.cjs')
const { newPhone, loginAdmin, collector, screenshot } = require('./browser')
const { avoidBoundary } = require('./clock')
const { api, mustApi } = require('./http')
const { login } = require('./seed')
const { randomUUID } = require('crypto')

const DAY = 24 * 3600_000
const COWS = ['C070', 'C071', 'C072', 'C073', 'C074']
const iso = (v) =>
  v instanceof Date || typeof v === 'number'
    ? new Date(v).toISOString()
    : new Date(String(v)).toISOString()
const day = (v) => iso(v).slice(0, 10)

async function setUp(base, token, seed) {
  const med = (name, milkDays, meatDays = 0) =>
    mustApi(base, '/api/medications', {
      method: 'POST',
      token,
      body: {
        name,
        withdrawal_milk_hours: 0,
        withdrawal_milk_days: milkDays,
        withdrawal_meat_days: meatDays,
      },
    }).then((r) => r.json)
  const treat = (tag, medId, daysAgo, extra = {}) =>
    mustApi(base, '/api/treatments', {
      method: 'POST',
      token,
      body: {
        animal_id: seed.idOf[tag],
        medications: [{ medication_id: medId, dosage: '5' }],
        treatment_date: new Date(Date.now() - daysAgo * DAY).toISOString(),
        ...extra,
      },
    }).then((r) => r.json)

  const meds = {
    short: await med('E2E P28 Short', 1),
    long: await med('E2E P28 Long', 4, 7),
    running: await med('E2E P28 Running', 3),
  }
  // A: finished withdrawal (given 3 days ago, 1 day) on C070
  const edited = await treat('C070', meds.short.id, 3)
  // B: an issue on C071 with one treatment
  const issue = (
    await mustApi(base, '/api/health-issues', {
      method: 'POST',
      token,
      body: {
        animal_id: seed.idOf.C071,
        issue_types: [(await mustApi(base, '/api/issue-types', { token })).json[0].code],
        severity: 'medium',
        observed_at: new Date(Date.now() - DAY).toISOString(),
      },
    })
  ).json
  const linked = await treat('C071', meds.short.id, 0.5, { health_issue_id: issue.id })
  // C: a group of two (C072, C073), R30 in all, given 5 days ago
  const batchId = randomUUID()
  await mustApi(base, '/api/treatments/batch', {
    method: 'POST',
    token,
    body: {
      batch_id: batchId,
      treatments: [{ animal_id: seed.idOf.C072 }, { animal_id: seed.idOf.C073 }],
      medications: [{ medication_id: meds.short.id }],
      total_cost: 30,
      treatment_date: new Date(Date.now() - 5 * DAY).toISOString(),
    },
  })
  // D: a running withdrawal on C074 (given 1 day ago, 3 days)
  const running = await treat('C074', meds.running.id, 1)
  return { meds, edited, issue, linked, batchId, running }
}

async function editMedicine({ page, base, db, shotDir }, { meds, edited }) {
  // The app's own view of the date: this harness's MariaDB helper reads DATETIME in the
  // machine's local zone, so a date taken from it can be a day off
  const given = edited.treatment_date
  const window = await db.rows(
    `select id, recording_date, session from milk_records where animal_id = ? and recording_date between ? and ?`,
    [edited.animal_id, day(given), day(Date.parse(iso(given)) + 4 * DAY)]
  )
  await page.goto(`${base}/treatments/${edited.id}`)
  await page.locator('[data-test="edit-one"]').click()
  await page.locator('select.med-select').first().waitFor({ timeout: 15_000 })
  await page.locator('select.med-select').first().selectOption(meds.long.id)
  await page.click('form button[type="submit"]')
  await page.waitForURL((u) => u.pathname === `/treatments/${edited.id}`, { timeout: 20_000 })
  const notice = page.locator('[data-test="milk-discarded"]')
  const shown = await waitUntil(() => notice.isVisible().catch(() => false), 15_000, 100)
  const text = shown ? await notice.innerText() : ''
  await screenshot(page, shotDir, 'edit-milk-discarded')
  check(
    `edit: the detail says ${window.length} milk records are now discarded`,
    text.includes(`${window.length} milk records`),
    text
  )
  const [row] = await db.rows('select * from treatments where id = ?', [edited.id])
  check('MariaDB: the treatment has the new medicine', row.medication_id === meds.long.id)
  const want = Date.parse(iso(row.treatment_date)) + 4 * DAY
  check(
    'MariaDB: its milk withdrawal now ends 4 days after it was given',
    Math.abs(Date.parse(iso(row.withdrawal_end_milk)) - want) < 1000,
    iso(row.withdrawal_end_milk)
  )
  const marked = await db.rows(
    'select id, discard_reason from milk_records where id in (?) and milk_discarded = 1',
    [window.map((r) => r.id)]
  )
  check(
    'MariaDB: every milking in the new window is discarded, with the reason',
    window.length > 0 &&
      marked.length === window.length &&
      marked.every((r) => /^Medication withdrawal until \d{4}-\d{2}-\d{2}$/.test(r.discard_reason)),
    `${marked.length}/${window.length}; given ${iso(given)}; kept ${JSON.stringify(
      window
        .filter((w) => !marked.some((m) => m.id === w.id))
        .map((w) => `${w.recording_date} ${w.session}`)
    )}`
  )
  const junctions = await db.rows(
    'select medication_id from treatment_medications where treatment_id = ?',
    [edited.id]
  )
  check(
    'MariaDB: the medicine list was replaced',
    junctions.length === 1 && junctions[0].medication_id === meds.long.id
  )
}

async function deleteIssue({ page, base, db, shotDir }, { issue, linked }) {
  await page.goto(`${base}/issues/${issue.id}`)
  const item = page.locator('.linked-item')
  const listed = await waitUntil(async () => (await item.count()) === 1, 15_000, 100)
  check('issue: the treatment given for it is listed', listed)
  await page.locator('.actions-section .btn-danger').click()
  const question = await page.locator('.dialog-text').innerText()
  await screenshot(page, shotDir, 'issue-delete-question')
  check(
    'issue: the delete question says its treatment goes too',
    /and its treatment\?/.test(question),
    question
  )
  await page.locator('.dialog-actions .btn-danger').click()
  const gone = await waitUntil(
    async () =>
      (await db.rows('select id from health_issues where id = ?', [issue.id])).length === 0,
    15_000,
    200
  )
  check('MariaDB: the issue is gone', gone)
  const treatment = await db.rows('select id from treatments where id = ?', [linked.id])
  check('MariaDB: and so is its treatment', treatment.length === 0)
  const tombstones = await db.rows(
    'select entity_type from sync_tombstones where entity_id in (?, ?)',
    [issue.id, linked.id]
  )
  check(
    'MariaDB: both have a tombstone, so other devices drop them',
    tombstones.some((t) => t.entity_type === 'healthIssues') &&
      tombstones.some((t) => t.entity_type === 'treatments'),
    JSON.stringify(tombstones)
  )
  const onDevice = await page.evaluate(
    async (id) =>
      new Promise((resolve) => {
        indexedDB.databases().then(async (list) => {
          const name = list.map((d) => d.name).find((n) => n?.startsWith('myherder_db_'))
          const req = indexedDB.open(name)
          req.onsuccess = () => {
            const get = req.result.transaction('treatments').objectStore('treatments').get(id)
            get.onsuccess = () => {
              req.result.close()
              resolve(!!get.result)
            }
          }
        })
      }),
    linked.id
  )
  check('device: the treatment is gone from the device too', !onDevice)
}

async function groupOffline({ page, context, base, db, watch, shotDir }, { batchId }) {
  const rows = await db.rows(
    'select id from treatments where batch_id = ? order by created_at, id',
    [batchId]
  )
  await page.goto(`${base}/treatments/${rows[0].id}/edit?group=1`)
  const cost = page.locator('#cost')
  await cost.waitFor({ timeout: 15_000 })
  check('group: the form shows the total cost of the group', (await cost.inputValue()) === '30')
  watch.bad = true
  await context.setOffline(true)
  await cost.fill('100.01')
  await page.fill('#notes', 'E2E group edit')
  await page.click('form button[type="submit"]')
  await page.waitForURL((u) => u.pathname === `/treatments/${rows[0].id}`, { timeout: 20_000 })
  const queued = await queueOf(page, 'treatments')
  await screenshot(page, shotDir, 'group-offline')
  const costs = queued.map((q) => q.data.cost)
  check(
    'group offline: one queued update per animal, the cost split to the cent',
    queued.length === 2 &&
      queued.every((q) => q.action === 'update') &&
      Math.round(costs.reduce((a, b) => a + b, 0) * 100) === 10001,
    JSON.stringify(queued.map((q) => q.data))
  )
  await context.setOffline(false)
  watch.bad = false
  check('group: everything is sent once the signal is back', await drained(page, 90_000))
  const after = await db.rows(
    'select cost, notes from treatments where batch_id = ? order by created_at, id',
    [batchId]
  )
  check(
    'MariaDB: both rows have the edit, and the costs add up to the new total',
    after.length === 2 &&
      after.every((r) => r.notes === 'E2E group edit') &&
      Math.round(after.reduce((s, r) => s + Number(r.cost), 0) * 100) === 10001 &&
      Number(after[0].cost) === 50.01,
    JSON.stringify(after)
  )
}

async function conflictKept({ page, context, base, db, token, watch, shotDir }, ctxData) {
  const { running, meds } = ctxData
  await page.goto(`${base}/treatments/${running.id}/edit`)
  const notes = page.locator('#notes')
  await notes.waitFor({ timeout: 15_000 })
  watch.bad = true
  await context.setOffline(true)
  await notes.fill('E2E unsent note')
  await page.click('form button[type="submit"]')
  await page.waitForURL((u) => u.pathname === `/treatments/${running.id}`, { timeout: 20_000 })
  // Meanwhile the medicine's withdrawal is made longer: the running treatment changes
  await mustApi(base, `/api/medications/${meds.running.id}`, {
    method: 'PUT',
    token,
    body: { name: meds.running.name, withdrawal_milk_hours: 0, withdrawal_milk_days: 5 },
  })
  await context.setOffline(false)
  watch.bad = false
  check('conflict: the queue empties once the signal is back', await drained(page, 90_000))
  const conflicts = await page.evaluate(async () => {
    const name = (await indexedDB.databases())
      .map((d) => d.name)
      .find((n) => n?.startsWith('myherder_db_'))
    return new Promise((resolve) => {
      const req = indexedDB.open(name)
      req.onsuccess = () => {
        const all = req.result.transaction('syncConflicts').objectStore('syncConflicts').getAll()
        all.onsuccess = () => {
          req.result.close()
          resolve(all.result)
        }
      }
    })
  })
  const mine = conflicts.find((c) => c.entityType === 'treatments' && c.entityId === running.id)
  check(
    'conflict: the device keeps the unsent edit as a conflict, not lost',
    mine?.data?.notes === 'E2E unsent note',
    JSON.stringify(conflicts.map((c) => ({ e: c.entityType, data: c.data })))
  )
  await page.click('.sync-indicator')
  const row = page.locator('.conflict-row')
  const visible = await waitUntil(async () => (await row.count()) > 0, 10_000, 100)
  await screenshot(page, shotDir, 'conflict-panel')
  check('conflict: the sync panel shows it', visible)
  await page.keyboard.press('Escape').catch(() => {})
  const [server] = await db.rows(
    'select notes, treatment_date, withdrawal_end_milk from treatments where id = ?',
    [running.id]
  )
  check(
    'MariaDB: the server kept its copy (the new withdrawal end, not the old note)',
    server.notes !== 'E2E unsent note' &&
      Math.abs(
        Date.parse(iso(server.withdrawal_end_milk)) -
          (Date.parse(iso(server.treatment_date)) + 5 * DAY)
      ) < 1000,
    JSON.stringify(server)
  )
}

/** The device's queued changes of one entity type. */
function queueOf(page, entityType) {
  return page.evaluate(async (type) => {
    const name = (await indexedDB.databases())
      .map((d) => d.name)
      .find((n) => n?.startsWith('myherder_db_'))
    return new Promise((resolve) => {
      const req = indexedDB.open(name)
      req.onsuccess = () => {
        const all = req.result.transaction('syncQueue').objectStore('syncQueue').getAll()
        all.onsuccess = () => {
          req.result.close()
          resolve(all.result.filter((e) => e.entityType === type))
        }
      }
    })
  }, entityType)
}

async function cleanUp({ base, db, token, seed }, data) {
  if (!data) return
  const { meds, edited, running, batchId, issue, linked } = data
  for (const id of [edited.id, running.id, linked.id]) {
    await api(base, `/api/treatments/${id}`, { method: 'DELETE', token })
  }
  await api(base, `/api/treatments/batch/${batchId}`, { method: 'DELETE', token })
  await api(base, `/api/health-issues/${issue.id}`, { method: 'DELETE', token })
  const cowIds = COWS.map((tag) => seed.idOf[tag])
  // Test data in the harness's own MariaDB: the seeded milkings back as they were
  await db.rows(
    `update milk_records set milk_discarded = 0, discard_reason = null
      where animal_id in (?) and discard_reason like 'Medication withdrawal until%'`,
    [cowIds]
  )
  for (const med of Object.values(meds)) {
    await api(base, `/api/medications/${med.id}`, { method: 'DELETE', token })
  }
  const left = await db.rows(
    `select (select count(*) from treatments where animal_id in (?)) as t,
            (select count(*) from health_issues where animal_id in (?)) as h,
            (select count(*) from milk_records where animal_id in (?) and milk_discarded = 1) as m`,
    [cowIds, cowIds, cowIds]
  )
  check(
    'cleaned up: C070-C074 have no treatments, issues or discarded milk again',
    Number(left[0].t) === 0 && Number(left[0].h) === 0 && Number(left[0].m) === 0,
    JSON.stringify(left[0])
  )
}

async function slice28(ctx) {
  const { browser, base, db, seed, shotDir } = ctx
  require('fs').mkdirSync(shotDir, { recursive: true })
  await avoidBoundary(8 * 60_000, 'slice 28')
  const token = await login(base, seed.admin)
  let data = null
  const watch = collector(base, 'admin')
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  try {
    data = await setUp(base, token, seed)
    await loginAdmin(phone, base, seed.admin)
    const run = { page, context, base, db, token, watch, shotDir }
    for (const [name, step] of [
      ['edit a treatment', editMedicine],
      ['delete an issue', deleteIssue],
      ['group edit without signal', groupOffline],
      ['unsent edit becomes a conflict', conflictKept],
    ]) {
      console.log(`\n── ${name}`)
      try {
        await step(run, data)
      } catch (err) {
        check(`${name}: ran to the end`, false, err.message.split('\n')[0])
        await context.setOffline(false).catch(() => {})
        watch.bad = false
      }
    }
    check('no clash besides the one made on purpose', (await idb(page, 'syncConflicts')) <= 1)
  } finally {
    await cleanUp({ base, db, token, seed }, data).catch((err) =>
      check('cleaned up', false, err.message)
    )
    check(
      'slice 28: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

module.exports = { slice28 }
