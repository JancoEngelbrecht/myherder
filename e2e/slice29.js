// Slice 29 (Phase 29, part A): calf milk after calving, usable totals.
//  - a worker who may only record milk gets each cow's last calving date with the pull and
//    sees the calf banner on calving days 1-5 only (day 7 none), Calf chosen by default;
//  - with signal: litres save as calf milk (discarded in MariaDB), pressing Use makes them
//    usable again;
//  - without signal: a save and a change to Use fold into one queued create, which reaches
//    MariaDB as `used` once the signal is back;
//  - a cow on milk withdrawal that calved shows the withdrawal warning, no Calf/Use, and
//    her milk is stored as withdrawal;
//  - milk taken out (part B): added without signal through the bar, it reaches MariaDB
//    once the signal is back; one added with signal is deleted again (the delete asks first,
//    leaves a tombstone);
//  - Milk History (Phase 32) shows the milk taken out of the range: with signal and, after a
//    reload, without it, with the same total and rows;
//  - the screen's footer (given, withdrawal, calf, taken out, usable) adds up to what the
//    server says for the session, and today's usable litres (KPI) equal the server's day total.
// Uses seeded cows C090-C094 (30 days of milk, no calving, no treatment). Leaves the seed as
// found: slice keys "25", "27", "28", "29" run before "26.x".
const {
  check,
  drained,
  idb,
  waitUntil,
  saveMilk,
  cardOf,
} = require('../scripts/weak-signal-check.cjs')
const { newPhone, loginWorker, collector, screenshot } = require('./browser')
const { avoidBoundary, phoneDate, phoneSession } = require('./clock')
const { api, mustApi } = require('./http')
const { login } = require('./seed')
const { phoneRows } = require('./slice263')

const DAY = 24 * 3600_000
// Calving this many days ago; the day the screen shows comes from the app's own answer
const CALVED = { C090: 2, C091: 6, C092: 1, C093: 1, C094: 4 }
const COWS = Object.keys(CALVED)
const LITRES = { C090: 7.5, C092: 6.5, C093: 9 }
const round2 = (n) => Math.round(n * 100) / 100

async function setUp(base, token, seed) {
  // What the cows look like now, to check they look the same at the end
  const before = {}
  for (const tag of COWS) {
    const a = (await mustApi(base, `/api/animals/${seed.idOf[tag]}`, { token })).json
    before[tag] = { status: a.status, life_phase_override: a.life_phase_override }
  }
  const calvings = []
  for (const [tag, daysAgo] of Object.entries(CALVED)) {
    const res = await mustApi(base, '/api/breeding-events', {
      method: 'POST',
      token,
      body: {
        animal_id: seed.idOf[tag],
        event_type: 'calving',
        event_date: new Date(Date.now() - daysAgo * DAY).toISOString(),
      },
    })
    calvings.push(res.json.id)
  }
  const med = (
    await mustApi(base, '/api/medications', {
      method: 'POST',
      token,
      body: {
        name: 'E2E P29 Withdrawal',
        withdrawal_milk_hours: 0,
        withdrawal_milk_days: 3,
        withdrawal_meat_days: 0,
      },
    })
  ).json
  const treatment = (
    await mustApi(base, '/api/treatments', {
      method: 'POST',
      token,
      body: {
        animal_id: seed.idOf.C093,
        medications: [{ medication_id: med.id, dosage: '5' }],
        treatment_date: new Date(Date.now() - 3_600_000).toISOString(),
      },
    })
  ).json
  // The app's view of each calving day (MariaDB DATE read here could be a zone off)
  const calvedOn = {}
  for (const tag of COWS) {
    const animal = (await mustApi(base, `/api/animals/${seed.idOf[tag]}`, { token })).json
    calvedOn[tag] = String(animal.last_calving_date ?? '').slice(0, 10)
  }
  return { calvings, med, treatment, calvedOn, before }
}

/** Calving day 1 = the calving day itself, as the screen counts. */
const calfDay = (calvedOn, date) => Math.round((Date.parse(date) - Date.parse(calvedOn)) / DAY) + 1

async function milkOf(db, animalId, date, session) {
  const rows = await db.rows(
    `select id, litres, milk_use, milk_discarded from milk_records
      where animal_id = ? and recording_date = ? and session = ?`,
    [animalId, date, session]
  )
  return rows
}

async function banners({ page, shotDir }, { calvedOn }, seed) {
  const date = phoneDate()
  const onDevice = await phoneRows(page, 'animals', seed.idOf.C090)
  check(
    'device: the milker has the calving date from the pull',
    String(onDevice?.last_calving_date ?? '').slice(0, 10) === calvedOn.C090,
    `${onDevice?.last_calving_date} vs ${calvedOn.C090}`
  )
  for (const tag of ['C090', 'C091', 'C092', 'C094']) {
    const n = calfDay(calvedOn[tag], date)
    const want = n >= 1 && n <= 5
    const card = cardOf(page, tag)
    const shown = await waitUntil(
      async () => (await card.locator('[data-calf-banner]').count()) === (want ? 1 : 0),
      10_000,
      100
    )
    check(`screen: ${tag} on calving day ${n}: calf banner ${want ? 'shown' : 'not shown'}`, shown)
    if (want) {
      const pressed = await card.locator('[data-use="calf"]').getAttribute('aria-pressed')
      check(`screen: ${tag} starts on Calf`, pressed === 'true', String(pressed))
    }
  }
  const sick = cardOf(page, 'C093')
  const warned = await waitUntil(
    async () => (await sick.locator('.withdrawal-banner').count()) === 1,
    10_000,
    100
  )
  check('screen: C093 (withdrawal, calved yesterday) shows the withdrawal warning', warned)
  check(
    'screen: and no Calf/Use buttons',
    (await sick.locator('[data-calf-banner], .calf-chip').count()) === 0
  )
  await screenshot(page, shotDir, 'calf-banner')
}

async function online({ page, db }, _data, seed) {
  const { date, session } = { date: phoneDate(), session: phoneSession() }
  const card = cardOf(page, 'C090')
  await saveMilk(card, LITRES.C090)
  const asCalf = await waitUntil(async () => {
    const [r] = await milkOf(db, seed.idOf.C090, date, session)
    return r?.milk_use === 'calf' && Number(r.milk_discarded) === 1
  }, 20_000)
  check('MariaDB: C090 saved as calf milk, not usable', asCalf)
  await card.locator('[data-use="used"]').click()
  const used = await waitUntil(async () => {
    const [r] = await milkOf(db, seed.idOf.C090, date, session)
    return r?.milk_use === 'used' && Number(r.milk_discarded) === 0
  }, 20_000)
  const rows = await milkOf(db, seed.idOf.C090, date, session)
  check(
    'MariaDB: pressing Use makes it usable, still one milking with the litres',
    used && rows.length === 1 && Number(rows[0].litres) === LITRES.C090,
    JSON.stringify(rows)
  )
  const sick = cardOf(page, 'C093')
  await saveMilk(sick, LITRES.C093)
  const withdrawal = await waitUntil(async () => {
    const [r] = await milkOf(db, seed.idOf.C093, date, session)
    return r?.milk_use === 'withdrawal' && Number(r.milk_discarded) === 1
  }, 20_000)
  check('MariaDB: C093 stored as withdrawal milk (withdrawal wins over calf)', withdrawal)
}

async function offline({ page, context, db, watch, shotDir }, _data, seed) {
  const { date, session } = { date: phoneDate(), session: phoneSession() }
  watch.bad = true
  await context.setOffline(true)
  const card = cardOf(page, 'C092')
  await saveMilk(card, LITRES.C092)
  await card.locator('[data-use="used"]').click()
  const folded = await waitUntil(async () => {
    const queue = ((await phoneRows(page, 'syncQueue')) ?? []).filter(
      (e) => e.entityType === 'milkRecords'
    )
    return queue.length === 1 && queue[0].action === 'create' && queue[0].data?.milk_use === 'used'
  }, 10_000)
  const queue = ((await phoneRows(page, 'syncQueue')) ?? []).filter(
    (e) => e.entityType === 'milkRecords'
  )
  await screenshot(page, shotDir, 'offline-use')
  check(
    'offline: the save and the change to Use are one queued create, marked used',
    folded,
    JSON.stringify(queue.map((q) => ({ action: q.action, data: q.data })))
  )
  await context.setOffline(false)
  watch.bad = false
  check('offline: everything is sent once the signal is back', await drained(page, 90_000))
  const rows = await milkOf(db, seed.idOf.C092, date, session)
  check(
    'MariaDB: C092 once, usable (`used`), with its litres',
    rows.length === 1 &&
      rows[0].milk_use === 'used' &&
      Number(rows[0].milk_discarded) === 0 &&
      Number(rows[0].litres) === LITRES.C092,
    JSON.stringify(rows)
  )
}

/** Type one entry into the open "Milk taken out" form and save it. */
async function addTakenOut(page, litres, reason, note = '') {
  await page.locator('[data-taken-out-add]').click()
  await page.locator('[data-taken-out-litres]').fill(String(litres))
  await page.locator(`[data-reason="${reason}"]`).click()
  if (note) await page.locator('[data-taken-out-note]').fill(note)
  await page.locator('[data-taken-out-save]').click()
  await page.locator('[data-taken-out-form]').waitFor({ state: 'detached', timeout: 10_000 })
}

async function takenOut({ page, context, db, watch, shotDir }, data, seed) {
  const { date, session } = { date: phoneDate(), session: phoneSession() }
  const rows = () =>
    db.rows(
      'select id, litres, reason, note, recorded_by from milk_taken_out where farm_id = ? and recording_date = ? and session = ?',
      [seed.farmId, date, session]
    )
  await page.locator('[data-taken-out-bar]').click()

  watch.bad = true
  await context.setOffline(true)
  await addTakenOut(page, 3.5, 'calves')
  const queued = ((await phoneRows(page, 'syncQueue')) ?? []).filter(
    (e) => e.entityType === 'milkTakenOut'
  )
  await screenshot(page, shotDir, 'taken-out-offline')
  check(
    'taken out offline: one queued create, for this session',
    queued.length === 1 &&
      queued[0].action === 'create' &&
      queued[0].data?.session === session &&
      queued[0].data?.recording_date === date,
    JSON.stringify(queued.map((q) => q.data))
  )
  await context.setOffline(false)
  watch.bad = false
  check('taken out: sent once the signal is back', await drained(page, 90_000))
  let saved = await rows()
  check(
    'MariaDB: the milk taken out is there once, 3.5 L for bigger calves',
    saved.length === 1 && Number(saved[0].litres) === 3.5 && saved[0].reason === 'calves',
    JSON.stringify(saved)
  )

  await addTakenOut(page, 1.5, 'other', 'E2E cheese')
  saved = await rows()
  const cheese = saved.find((r) => r.note === 'E2E cheese')
  check('MariaDB: an entry with "Other" and its note, added with signal', !!cheese)
  const row = page.locator('[data-taken-out-row]', { hasText: 'E2E cheese' })
  await row.locator('[data-taken-out-delete]').click()
  await page.locator('.dialog-actions .btn-danger').click()
  const gone = await waitUntil(
    async () => !(await rows()).some((r) => r.note === 'E2E cheese'),
    15_000,
    200
  )
  check('MariaDB: deleted again after the question', gone)
  const tomb = cheese
    ? await db.rows('select entity_type from sync_tombstones where entity_id = ?', [cheese.id])
    : []
  check(
    'MariaDB: with a tombstone, so other devices drop it',
    tomb.some((t) => t.entity_type === 'milkTakenOut')
  )
  data.takenOut = true
}

async function totals({ page, base, token }) {
  const { date, session } = { date: phoneDate(), session: phoneSession() }
  const server = (await mustApi(base, `/api/milk-records/summary?date=${date}`, { token })).json
  const want = server.sessions[session]
  const footer = page.locator('[data-summary-litres]')
  const read = async () => {
    const text = await footer.innerText().catch(() => '')
    const part = (label) => Number(text.match(new RegExp(`${label} ([\\d.]+) L`))?.[1] ?? 0)
    return {
      text,
      given: part('Given'),
      withdrawal: part('Withdrawal'),
      calf: part('Calf'),
      takenOut: part('Taken out'),
      usable: Number(text.match(/Usable (-?[\d.]+) L/)?.[1] ?? NaN),
    }
  }
  const same = (s) =>
    s.given === round2(want.total) &&
    s.withdrawal === round2(want.withdrawal) &&
    s.calf === round2(want.calf) &&
    s.takenOut === round2(want.taken_out) &&
    s.usable === round2(want.usable)
  await waitUntil(async () => same(await read()), 15_000, 200)
  const shown = await read()
  check(
    'footer: given, withdrawal, calf, taken out and usable match the server for this session',
    same(shown),
    `${shown.text} | server ${JSON.stringify(want)}`
  )
  check(
    'server: given = usable + withdrawal + calf + taken out, with the 3.5 L taken out',
    round2(want.usable + want.withdrawal + want.calf + want.taken_out) === round2(want.total) &&
      want.taken_out === 3.5,
    JSON.stringify(want)
  )
  const kpi = (await mustApi(base, '/api/analytics/daily-kpis', { token })).json
  check(
    "KPI: today's litres are the day's usable milk",
    round2(Number(kpi.litres_today)) === round2(server.sessions.day.usable),
    `${kpi.litres_today} vs ${server.sessions.day.usable}`
  )
  for (const format of ['pdf', 'xlsx']) {
    const res = await api(
      base,
      `/api/reports/discarded-milk?from=${date}&to=${date}&format=${format}`,
      { token }
    )
    check(
      `report: discarded and used milk (${format}) is made`,
      res.status === 200,
      `${res.status}`
    )
  }
}

/** Milk History lists the milk taken out (3.5 L, one entry left by the step before). */
async function history({ page, context, base, watch, shotDir }) {
  const card = page.locator('[data-taken-out-history]')
  const total = () => card.locator('[data-taken-out-total]').innerText()
  const looksRight = async (label) => {
    await card.waitFor({ timeout: 30_000 })
    const text = await total()
    check(
      `milk history ${label}: the card says 3.5 L taken out (1)`,
      /3\.5 L \(1\)/.test(text),
      text
    )
    await card.locator('[data-taken-out-bar]').click()
    const rows = card.locator('[data-taken-out-row]')
    check(
      `milk history ${label}: one row, bigger calves, with its date`,
      (await rows.count()) === 1 &&
        /Bigger calves/.test(await rows.first().innerText()) &&
        (await rows.first().locator('[data-taken-out-when]').count()) === 1
    )
  }
  await page.goto(`${base}/milk/history`)
  await looksRight('with signal')
  await screenshot(page, shotDir, 'taken-out-history')

  watch.bad = true
  await context.setOffline(true)
  await page.goto(`${base}/milk/history`)
  await looksRight('without signal')
  await context.setOffline(false)
  watch.bad = false
}

async function cleanUp({ base, db, token, seed }, data) {
  if (!data) return
  const ids = COWS.map((tag) => seed.idOf[tag])
  // Every milking of these cows saved by this slice, whatever date it landed on (the seed's
  // history is older than the slice)
  const made = await db.rows(
    'select id from milk_records where animal_id in (?) and milk_use is not null',
    [ids]
  )
  const today = await db.rows(
    'select id from milk_records where animal_id in (?) and recording_date >= ?',
    [ids, phoneDate(-1)]
  )
  for (const { id } of today) if (!made.some((m) => m.id === id)) made.push({ id })
  for (const { id } of made) await api(base, `/api/milk-records/${id}`, { method: 'DELETE', token })
  await api(base, `/api/treatments/${data.treatment.id}`, { method: 'DELETE', token })
  for (const id of data.calvings) {
    await api(base, `/api/breeding-events/${id}`, { method: 'DELETE', token })
  }
  await api(base, `/api/medications/${data.med.id}`, { method: 'DELETE', token })
  // Milk taken out: the seed has none, so every row of the farm is this slice's
  const takenOut = await db.rows('select id from milk_taken_out where farm_id = ?', [seed.farmId])
  for (const { id } of takenOut) {
    await api(base, `/api/milk-taken-out/${id}`, { method: 'DELETE', token })
  }
  const [{ n: takenLeft }] = await db.rows(
    'select count(*) as n from milk_taken_out where farm_id = ?',
    [seed.farmId]
  )
  check('cleaned up: no milk taken out left', Number(takenLeft) === 0, String(takenLeft))
  const [left] = await db.rows(
    `select (select count(*) from animals where id in (?) and last_calving_date is not null) as c,
            (select count(*) from breeding_events where animal_id in (?)) as b,
            (select count(*) from treatments where animal_id in (?)) as t,
            (select count(*) from milk_records where animal_id in (?) and recording_date >= ?) as m,
            (select count(*) from milk_records where animal_id in (?) and milk_use is not null) as u`,
    [ids, ids, ids, ids, phoneDate(-1), ids]
  )
  check(
    'cleaned up: C090-C094 have no calving, treatment or milk of today again',
    Object.values(left).every((n) => Number(n) === 0),
    JSON.stringify(left)
  )
  const changed = []
  for (const tag of COWS) {
    const a = (await mustApi(base, `/api/animals/${seed.idOf[tag]}`, { token })).json
    const was = data.before[tag]
    if (a.status !== was.status || a.life_phase_override !== was.life_phase_override)
      changed.push(
        `${tag}: ${a.status}/${a.life_phase_override} (was ${was.status}/${was.life_phase_override})`
      )
  }
  check(
    'cleaned up: status and life phase of C090-C094 as before',
    !changed.length,
    changed.join('; ')
  )
}

async function slice29(ctx) {
  const { browser, base, db, seed, shotDir } = ctx
  require('fs').mkdirSync(shotDir, { recursive: true })
  await avoidBoundary(6 * 60_000, 'slice 29')
  const token = await login(base, seed.admin)
  let data = null
  const watch = collector(base, 'worker')
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  try {
    data = await setUp(base, token, seed)
    await loginWorker(phone, base, seed.milker)
    await page.goto(`${base}/milk`)
    await page.locator('.milk-entry-card').first().waitFor({ timeout: 30_000 })
    const run = { page, context, base, db, token, watch, shotDir }
    for (const [name, step] of [
      ['calf banner', banners],
      ['calf or use with signal', online],
      ['use without signal', offline],
      ['milk taken out', takenOut],
      ['totals add up', totals],
      ['milk history shows it', history],
    ]) {
      console.log(`\n── ${name}`)
      try {
        await step(run, data, seed)
      } catch (err) {
        check(`${name}: ran to the end`, false, err.message.split('\n')[0])
        await context.setOffline(false).catch(() => {})
        watch.bad = false
      }
    }
    check('no clashes', (await idb(page, 'syncConflicts')) === 0)
  } finally {
    await cleanUp({ base, db, token, seed }, data).catch((err) =>
      check('cleaned up', false, err.message)
    )
    check(
      'slice 29: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

module.exports = { slice29 }
