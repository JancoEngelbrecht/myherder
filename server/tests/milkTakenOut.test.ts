// Phase 29 part B (plans/usable-milk.md): milk taken out of a session's usable milk.
// usable = given − withdrawal − calf − taken out, the same in every total.
const { randomUUID } = require('crypto')
const request = require('supertest')
const ExcelJS = require('exceljs')
const app = require('../app')
const db = require('../config/database')
const {
  ADMIN_ID,
  DEFAULT_FARM_ID,
  seedUsers,
  seedFarm,
  seedFarmUser,
  tokenForFarm,
} = require('./helpers/setup')
const { adminToken, workerTokenWith } = require('./helpers/tokens')
// The farm's date, as the routes use: the machine's own date differs on a UTC machine 00:00-02:00 SAST
const { farmClock } = require('../helpers/farmTime')

const MILK = ['can_record_milk']
const today = () => farmClock().date

const post = (body: Record<string, unknown>, token: string = adminToken()) =>
  request(app)
    .post('/api/milk-taken-out')
    .set('Authorization', token)
    .send({
      id: randomUUID(),
      recording_date: today(),
      session: 'morning',
      litres: 5,
      reason: 'household',
      ...body,
    })
const put = (id: string, body: Record<string, unknown>, token: string = adminToken()) =>
  request(app).put(`/api/milk-taken-out/${id}`).set('Authorization', token).send(body)
const del = (id: string, token: string = adminToken()) =>
  request(app).delete(`/api/milk-taken-out/${id}`).set('Authorization', token)
const get = async (path: string, token: string = adminToken()) =>
  request(app).get(path).set('Authorization', token)
const push = (changes: unknown[], token: string = adminToken()) =>
  request(app).post('/api/sync/push').set('Authorization', token).send({
    deviceId: randomUUID(),
    changes,
  })

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

describe('validation', () => {
  it.each([
    ['litres 0', { litres: 0 }],
    ['litres too many', { litres: 10000 }],
    ['an unknown reason', { reason: 'cats' }],
    ['an unknown session', { session: 'night' }],
    ['no date', { recording_date: undefined }],
  ])('refuses %s', async (_name, body) => {
    expect((await post(body)).status).toBe(400)
  })

  it('"other" needs a note, on create and on update', async () => {
    const res = await post({ reason: 'other' })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('NOTE_REQUIRED')

    const ok = await post({ reason: 'other', note: 'Cheese' })
    expect(ok.status).toBe(201)
    expect((await put(ok.body.id, { note: '' })).status).toBe(400)

    const household = await post({})
    expect((await put(household.body.id, { reason: 'other' })).status).toBe(400)
    expect((await put(household.body.id, { reason: 'other', note: 'Neighbour' })).status).toBe(200)
  })

  it('an edit based on an older version is refused (409), not applied', async () => {
    const { body } = await post({})
    const res = await push([
      {
        entityType: 'milkTakenOut',
        action: 'update',
        id: body.id,
        data: { litres: 9 },
        baseUpdatedAt: '2000-01-01T00:00:00.000Z',
      },
    ])
    expect(res.body.results[0].status).not.toBe('applied')
    expect(Number((await db('milk_taken_out').where({ id: body.id }).first()).litres)).toBe(5)
  })

  it('date and session can not change on update', async () => {
    const { body } = await post({ session: 'morning' })
    await put(body.id, { session: 'evening', recording_date: '2019-01-01', litres: 6 })
    const row = await db('milk_taken_out').where({ id: body.id }).first()
    expect(row.session).toBe('morning')
    expect(Number(row.litres)).toBe(6)
  })
})

describe('who may do what', () => {
  it('any milker adds; the list names who added each one', async () => {
    const milker = await workerTokenWith(MILK)
    const { body, status } = await post({ litres: 3.25 }, milker)
    expect(status).toBe(201)
    const list = (await get(`/api/milk-taken-out?date=${today()}&session=morning`)).body
    const mine = list.find((r: any) => r.id === body.id)
    expect(mine).toMatchObject({ litres: expect.anything(), reason: 'household' })
    expect(mine.recorded_by_name).toBeTruthy()
  })

  it('the recorder and an admin may edit and delete; another milker gets 403', async () => {
    const milker = await workerTokenWith(MILK)
    const other = await workerTokenWith(['can_record_milk', 'can_log_issues'])
    const { body } = await post({}, milker)
    expect((await put(body.id, { litres: 7 }, other)).status).toBe(403)
    expect((await del(body.id, other)).status).toBe(403)
    expect((await put(body.id, { litres: 7 }, milker)).status).toBe(200)
    expect((await put(body.id, { litres: 8 })).status).toBe(200)
    expect((await del(body.id, milker)).status).toBe(200)
  })

  it('a worker without can_record_milk gets 403, and no rows in the pull', async () => {
    const none = await workerTokenWith(['can_log_issues'])
    expect((await post({}, none)).status).toBe(403)
    expect((await get(`/api/milk-taken-out?date=${today()}`, none)).status).toBe(403)
    const pull = await get('/api/sync/pull?full=1', none)
    expect(pull.status).toBe(200)
    expect(pull.body.milkTakenOut).toBeUndefined()
  })

  it('a milker gets the rows with the pull', async () => {
    const { body } = await post({})
    const pull = await get('/api/sync/pull?full=1&windowed=1', await workerTokenWith(MILK))
    expect(pull.body.milkTakenOut.map((r: any) => r.id)).toContain(body.id)
    expect(pull.body.windows.milkTakenOut).toMatchObject({ column: 'recording_date' })
    const mine = pull.body.milkTakenOut.find((r: any) => r.id === body.id)
    expect(mine.recorded_by_name).toBeTruthy()
    // Older than the 90-day window: online only
    const old = await post({ recording_date: '2019-01-15' })
    const again = await get('/api/sync/pull?full=1&windowed=1', await workerTokenWith(MILK))
    expect(again.body.milkTakenOut.map((r: any) => r.id)).not.toContain(old.body.id)
  })

  it('an app update asks for the new table whole, the rest stays incremental', async () => {
    const { body } = await post({})
    const token = await workerTokenWith(MILK)
    // A pull time after the entry was made: the older app already moved past it
    const since = new Date(Date.now() + 60_000).toISOString()
    const plain = await get(`/api/sync/pull?windowed=1&since=${since}`, token)
    expect(plain.body.milkTakenOut.map((r: any) => r.id)).not.toContain(body.id)
    const fresh = await get(`/api/sync/pull?windowed=1&since=${since}&fresh=milkTakenOut`, token)
    expect(fresh.status).toBe(200)
    expect(fresh.body.fullPull).toBe(false)
    expect(fresh.body.milkTakenOut.map((r: any) => r.id)).toContain(body.id)
    expect(fresh.body.milkRecords).toEqual([])
    expect((await get('/api/sync/pull?fresh=milk;drop', token)).status).toBe(400)
  })

  it("another farm's entry is not found", async () => {
    const farmId = await seedFarm(db, 'TOFARM', 'Taken Out Farm')
    const userId = await seedFarmUser(db, farmId, { username: 'to_admin', password: 'pass123' })
    const { body } = await post({})
    const theirs = tokenForFarm(farmId, userId)
    expect((await put(body.id, { litres: 1 }, theirs)).status).toBe(404)
    expect((await del(body.id, theirs)).status).toBe(404)
    const list = (await get(`/api/milk-taken-out?date=${today()}`, theirs)).body
    expect(list.find((r: any) => r.id === body.id)).toBeUndefined()
  })

  it('a list without a date or range is refused', async () => {
    expect((await get('/api/milk-taken-out')).status).toBe(400)
  })
})

describe('through sync push', () => {
  it('the same create twice is one row; a delete leaves a tombstone', async () => {
    const id = randomUUID()
    const data = {
      id,
      recording_date: today(),
      session: 'afternoon',
      litres: 4,
      reason: 'calves',
    }
    const change = { entityType: 'milkTakenOut', action: 'create', id, data }
    const token = await workerTokenWith(MILK)
    expect((await push([change], token)).body.results[0].status).toBe('applied')
    await push([change], token)
    expect(await db('milk_taken_out').where({ id })).toHaveLength(1)

    const gone = await push([{ entityType: 'milkTakenOut', action: 'delete', id }], token)
    expect(gone.body.results[0].status).toBe('applied')
    expect(await db('milk_taken_out').where({ id }).first()).toBeUndefined()
    const tomb = await db('sync_tombstones').where({ entity_id: id }).first()
    expect(tomb.entity_type).toBe('milkTakenOut')
  })

  it('"other" without a note is refused from the device too', async () => {
    const id = randomUUID()
    const res = await push([
      {
        entityType: 'milkTakenOut',
        action: 'create',
        id,
        data: { id, recording_date: today(), session: 'morning', litres: 2, reason: 'other' },
      },
    ])
    expect(res.body.results[0].status).not.toBe('applied')
    expect(await db('milk_taken_out').where({ id }).first()).toBeUndefined()
  })
})

// ── Totals: one data set, the same numbers everywhere ───────────────────────

describe('usable = given − withdrawal − calf − taken out', () => {
  const DAY = '2019-07-02'
  const RANGE = 'from=2019-07-01&to=2019-07-31'
  // Given 30 (normal 20, calf 6, withdrawal 4); taken out 5 + 3 → usable 12
  beforeAll(async () => {
    const cow = randomUUID()
    const calfCow = randomUUID()
    const wdCow = randomUUID()
    for (const [id, tag] of [
      [cow, 'TO-NORMAL'],
      [calfCow, 'TO-CALF'],
      [wdCow, 'TO-WD'],
    ]) {
      await db('animals').insert({
        id,
        farm_id: DEFAULT_FARM_ID,
        tag_number: tag,
        sex: 'female',
        status: 'active',
        life_phase_override: 'cow',
      })
    }
    const milking = (animal_id: string, litres: number, use: string | null) =>
      db('milk_records').insert({
        id: randomUUID(),
        farm_id: DEFAULT_FARM_ID,
        animal_id,
        recorded_by: ADMIN_ID,
        session: 'morning',
        litres,
        recording_date: DAY,
        milk_use: use,
        milk_discarded: use === 'calf' || use === 'withdrawal',
      })
    await milking(cow, 20, null)
    await milking(calfCow, 6, 'calf')
    await milking(wdCow, 4, 'withdrawal')
    await post({ recording_date: DAY, litres: 5, reason: 'calves' })
    await post({ recording_date: DAY, litres: 3, reason: 'spoiled', note: 'Bucket fell' })
    // A month with only milk taken out
    await post({ recording_date: '2019-08-10', session: 'evening', litres: 2 })
  })

  it('summary: per session and day', async () => {
    const { sessions } = (await get(`/api/milk-records/summary?date=${DAY}`)).body
    expect(sessions.morning).toMatchObject({
      total: 30,
      withdrawal: 4,
      calf: 6,
      taken_out: 8,
      usable: 12,
    })
    expect(sessions.day).toMatchObject({ total: 30, taken_out: 8, usable: 12 })
  })

  it('a session with only milk taken out shows a negative usable total, not clamped', async () => {
    const { sessions } = (await get('/api/milk-records/summary?date=2019-08-10')).body
    expect(sessions.evening).toMatchObject({ total: 0, taken_out: 2, usable: -2, count: 0 })
  })

  it('milk-trends and wasted-milk; a month with only milk taken out still shows', async () => {
    const trends = (await get('/api/analytics/milk-trends?from=2019-07-01&to=2019-08-31')).body
    expect(trends.months).toHaveLength(2)
    expect(trends.months[0]).toMatchObject({
      month: '2019-07',
      total_litres: 12,
      given_litres: 30,
      taken_out_litres: 8,
    })
    expect(trends.months[1]).toMatchObject({ month: '2019-08', total_litres: -2, given_litres: 0 })
    const wasted = (await get('/api/analytics/wasted-milk?from=2019-07-01&to=2019-08-31')).body
    expect(wasted.months[0]).toMatchObject({
      withdrawal_litres: 4,
      calf_litres: 6,
      taken_out_litres: 8,
    })
    expect(wasted.months[1]).toMatchObject({ discarded_litres: 0, taken_out_litres: 2 })
    expect(wasted.total_taken_out).toBe(10)
  })

  it("daily KPI: today's usable litres minus milk taken out", async () => {
    const before = (await get('/api/analytics/daily-kpis')).body.litres_today
    await post({ litres: 1.5, session: 'late_morning' })
    const after = (await get('/api/analytics/daily-kpis')).body.litres_today
    expect(Math.round((before - after) * 100) / 100).toBe(1.5)
  })

  async function xlsxRows(slug: string) {
    const res = await request(app)
      .get(`/api/reports/${slug}?${RANGE}&format=xlsx`)
      .set('Authorization', adminToken())
      .buffer(true)
      .parse((r: any, cb: any) => {
        const chunks: Buffer[] = []
        r.on('data', (c: Buffer) => chunks.push(c))
        r.on('end', () => cb(null, Buffer.concat(chunks)))
      })
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(res.body)
    const rows: any[][] = []
    wb.worksheets[0].eachRow((row: any) => rows.push(row.values.slice(1)))
    return rows
  }

  it('production report: cow TOTAL, then milk taken out, then USABLE TOTAL', async () => {
    const rows = await xlsxRows('milk-production')
    const header = rows.find((r) => r[0] === 'Tag #')!
    const litres = header.indexOf('Usable Litres')
    const byTag = Object.fromEntries(rows.map((r) => [r[0], r]))
    expect(byTag.TOTAL[litres]).toBe('20.00')
    expect(byTag['Milk taken out'][litres]).toBe('-8.00')
    expect(byTag['USABLE TOTAL'][litres]).toBe('12.00')
  })

  it('discarded and used milk report: a third section, per reason, in the TOTAL', async () => {
    const rows = await xlsxRows('discarded-milk')
    const header = rows.find((r) => r[0] === 'Date')!
    const litres = header.indexOf('Litres')
    const tag = header.indexOf('Tag #')
    const notes = header.indexOf('Notes')
    const firsts = rows.map((r) => String(r[0]))
    const at = firsts.indexOf('Milk taken out')
    expect(at).toBeGreaterThan(firsts.indexOf('Calf'))
    const section = rows.slice(at + 1, firsts.indexOf('Milk taken out: subtotal'))
    const entries = section.filter((r) => r[tag] === '—')
    expect(entries).toHaveLength(2)
    expect(entries.find((r) => r[notes] === 'Bucket fell')).toBeTruthy()
    expect(rows.find((r) => r[0] === 'Bigger calves: subtotal')![litres]).toBe('5.00')
    expect(rows.find((r) => r[0] === 'Spilled or spoiled: subtotal')![litres]).toBe('3.00')
    expect(rows.find((r) => r[0] === 'Milk taken out: subtotal')![litres]).toBe('8.00')
    expect(rows.find((r) => r[0] === 'TOTAL')![litres]).toBe('18.00')
  })
})
