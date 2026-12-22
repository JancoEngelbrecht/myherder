// Slice 27 (Phase 27): settings follow through.
//  - an admin who makes a medicine's milk withdrawal longer on the device sees the cow
//    on it now and the milk from the added days; MariaDB has the treatment's new end and
//    that milk marked discarded, and new milk on an added day is discarded on arrival;
//  - a worker's removed permission is refused on her next request and a granted one works
//    at once (the answer asks the app to renew its login); her device drops the menu
//    without logging her out.
// Uses seeded cow C050 (30 days of milk, no treatment) and a worker made here.
const { check, waitUntil } = require('../scripts/weak-signal-check.cjs')
const { newPhone, loginAdmin, loginWorker, collector, screenshot } = require('./browser')
const { phoneDate, avoidBoundary } = require('./clock')
const { api, mustApi } = require('./http')
const { login } = require('./seed')

const DAY = 24 * 3600_000
const MED = 'E2E Phase 27'
const COW = 'C050'
const PERM_WORKER = { username: 'perm27', pin: '2727' }

const iso = (v) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString())

async function withdrawal(ctx) {
  const { browser, base, db, seed, shotDir } = ctx
  const token = await login(base, seed.admin)
  const med = (
    await mustApi(base, '/api/medications', {
      method: 'POST',
      token,
      body: {
        name: MED,
        withdrawal_milk_hours: 0,
        withdrawal_milk_days: 3,
        withdrawal_meat_days: 0,
      },
    })
  ).json
  const cowId = seed.idOf[COW]
  // Treated 4 days ago with a 3-day medicine: the withdrawal ended yesterday
  const treatment = (
    await mustApi(base, '/api/treatments', {
      method: 'POST',
      token,
      body: {
        animal_id: cowId,
        medications: [{ medication_id: med.id, dosage: '5 ml' }],
        treatment_date: new Date(Date.now() - 4 * DAY).toISOString(),
      },
    })
  ).json
  const today = (
    await mustApi(base, '/api/milk-records', {
      method: 'POST',
      token,
      body: { animal_id: cowId, session: 'morning', litres: 9.5, recording_date: phoneDate(0) },
    })
  ).json
  check('withdrawal: milk recorded today after the old end is kept', !today.milk_discarded)
  const oldEndDate = iso(treatment.withdrawal_end_milk).slice(0, 10)
  const inWindow = await db.rows(
    `select id from milk_records where animal_id = ? and recording_date >= ? and milk_discarded = 0`,
    [cowId, oldEndDate]
  )
  const before = await db.rows(
    `select id from milk_records where animal_id = ? and recording_date < ? and milk_discarded = 0`,
    [cowId, oldEndDate]
  )

  const created = [today.id]
  const watch = collector(base, 'admin')
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  try {
    await loginAdmin(phone, base, seed.admin)
    await page.goto(`${base}/admin/medications`)
    await page.locator('.search-bar input').fill(MED)
    const card = page.locator(`.med-card:has(.med-name:text-is("${MED}"))`)
    await card.waitFor({ timeout: 15_000 })
    await card.locator('button:has-text("Edit")').click()
    check(
      'admin: the edit form says a change reaches animals on this medicine now',
      await page.locator('.withdrawal-follow-hint').isVisible()
    )
    await page.fill('#milk-days', '6')
    await page.click('.form-card button[type="submit"]')
    const summary = page.locator('.recalc-card')
    const shown = await waitUntil(() => summary.isVisible().catch(() => false), 15_000, 100)
    const text = shown ? await summary.innerText() : ''
    await screenshot(page, shotDir, 'withdrawal-summary')
    check('admin: the summary names the cow on the medicine', text.includes(COW), text)
    check(
      `admin: the summary lists the ${inWindow.length} milkings from the added days`,
      text.includes(`Milk marked as discarded (${inWindow.length})`),
      text
    )

    const row = (await db.rows('select * from treatments where id = ?', [treatment.id]))[0]
    const want = new Date(iso(row.treatment_date)).getTime() + 6 * DAY
    check(
      'MariaDB: the treatment now ends 6 days after it was given',
      Math.abs(new Date(iso(row.withdrawal_end_milk)).getTime() - want) < 1000,
      `${iso(row.withdrawal_end_milk)}`
    )
    const marked = await db.rows(
      `select id, discard_reason from milk_records where id in (?) and milk_discarded = 1`,
      [inWindow.map((r) => r.id)]
    )
    check(
      'MariaDB: every milking from the added days is discarded, with the reason',
      marked.length === inWindow.length &&
        marked.every((r) =>
          /^Medication withdrawal until \d{4}-\d{2}-\d{2}$/.test(r.discard_reason)
        ),
      `${marked.length}/${inWindow.length}`
    )
    const untouched = await db.rows(
      `select id from milk_records where id in (?) and milk_discarded = 0`,
      [before.map((r) => r.id)]
    )
    check(
      'MariaDB: milk from before the old end is left alone',
      untouched.length === before.length,
      `${untouched.length}/${before.length}`
    )
    const fresh = (
      await mustApi(base, '/api/milk-records', {
        method: 'POST',
        token,
        body: { animal_id: cowId, session: 'evening', litres: 7, recording_date: phoneDate(0) },
      })
    ).json
    created.push(fresh.id)
    check('withdrawal: new milk on an added day is discarded on arrival', !!fresh.milk_discarded)
  } finally {
    // Leave the seed as found: the other slices expect only the seeded cow on withdrawal
    // (and slice keys "25"/"27" run before "26.x")
    await cleanUp({
      base,
      db,
      token,
      cowId,
      medId: med.id,
      treatmentId: treatment.id,
      created,
      inWindow,
    })
    check(
      'withdrawal: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

async function cleanUp({ base, db, token, cowId, medId, treatmentId, created, inWindow }) {
  await api(base, `/api/treatments/${treatmentId}`, { method: 'DELETE', token })
  for (const id of created) await api(base, `/api/milk-records/${id}`, { method: 'DELETE', token })
  if (inWindow.length) {
    // Test data in the harness's own MariaDB: put the seeded milkings back as they were
    await db.rows(
      `update milk_records set milk_discarded = 0, discard_reason = null where id in (?)`,
      [inWindow.map((r) => r.id)]
    )
  }
  await api(base, `/api/medications/${medId}`, { method: 'DELETE', token })
  const left = await db.rows(
    `select count(*) as n from treatments where animal_id = ? and withdrawal_end_milk > utc_timestamp()`,
    [cowId]
  )
  check('withdrawal: cleaned up (C050 off withdrawal again)', Number(left[0].n) === 0)
}

async function permissions(ctx) {
  const { browser, base, seed, shotDir } = ctx
  const admin = await login(base, seed.admin)
  const user = (
    await mustApi(base, '/api/users', {
      method: 'POST',
      token: admin,
      body: {
        ...PERM_WORKER,
        full_name: 'Perm Worker',
        role: 'worker',
        language: 'en',
        permissions: ['can_record_milk', 'can_log_breeding'],
      },
    })
  ).json
  const worker = { ...PERM_WORKER, farm: seed.admin.farm }
  const setPermissions = (permissions) =>
    mustApi(base, `/api/users/${user.id}`, { method: 'PATCH', token: admin, body: { permissions } })

  const watch = collector(base, 'worker')
  // Her device may ask once with the old login before it is renewed
  watch.allowStatus = [403]
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  try {
    await loginWorker(phone, base, worker)
    const breedTab = page.locator('a[href="/breed"]')
    check('permissions: the worker sees the Breed tab', (await breedTab.count()) > 0)
    const deviceToken = await page.evaluate(() => localStorage.getItem('auth_token'))

    await setPermissions(['can_record_milk'])
    const refused = await api(base, '/api/breeding-events', { token: deviceToken })
    check(
      'permissions: a removed permission is refused on the next request',
      refused.status === 403,
      String(refused.status)
    )
    check(
      'permissions: and the answer asks the app to renew its login',
      refused.headers.get('x-session-refresh') === '1'
    )

    await setPermissions(['can_record_milk', 'can_log_issues'])
    const allowed = await api(base, '/api/health-issues', { token: deviceToken })
    check(
      'permissions: a granted permission works at once, same login',
      allowed.status === 200,
      String(allowed.status)
    )

    // The device asks the server something (any screen does) and renews quietly
    await page.goto(`${base}/milk`)
    const gone = await waitUntil(async () => (await breedTab.count()) === 0, 20_000, 200)
    await screenshot(page, shotDir, 'permissions-after')
    check('permissions: the device drops the Breed tab without a new login', gone)
    check('permissions: and is still logged in', !new URL(page.url()).pathname.startsWith('/login'))
  } finally {
    check(
      'permissions: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

async function slice27(ctx) {
  require('fs').mkdirSync(ctx.shotDir, { recursive: true })
  for (const [name, run] of [
    ['withdrawal', withdrawal],
    ['permissions', permissions],
  ]) {
    console.log(`\n── ${name}`)
    await avoidBoundary(5 * 60_000, name)
    try {
      await run(ctx)
    } catch (err) {
      check(`${name}: ran to the end`, false, err.message.split('\n')[0])
    }
  }
}

module.exports = { slice27 }
