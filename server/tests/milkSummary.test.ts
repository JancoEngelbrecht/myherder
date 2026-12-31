// Phase 29 (plans/usable-milk.md): one data set (normal, used, calf, withdrawal) gives the
// same numbers everywhere: given = usable + calf + withdrawal; producers count all given.
const { randomUUID } = require('crypto')
const request = require('supertest')
const ExcelJS = require('exceljs')
const app = require('../app')
const db = require('../config/database')
const { ADMIN_ID, DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')
// The farm's date, as the routes use: the machine's own date differs on a UTC machine 00:00-02:00 SAST
const { farmClock } = require('../helpers/farmTime')

const DATES = ['2018-05-01', '2018-05-02', '2018-05-03']
const RANGE = 'from=2018-05-01&to=2018-05-31'
// Per day: normal 10, used 6, calf 4, withdrawal 3 → given 23, usable 16
const GIVEN = 23 * 3
const USABLE = 16 * 3
const CALF = 4 * 3
const WITHDRAWAL = 3 * 3

let normalCow: string
let calfOnlyCow: string

async function createAnimal(tag: string) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: tag,
    sex: 'female',
    status: 'active',
    life_phase_override: 'cow',
  })
  return id
}

async function milking(
  animalId: string,
  date: string,
  session: string,
  litres: number,
  use: string | null
) {
  await db('milk_records').insert({
    id: randomUUID(),
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    recorded_by: ADMIN_ID,
    session,
    litres,
    recording_date: date,
    milk_use: use,
    milk_discarded: use === 'calf' || use === 'withdrawal',
    discard_reason: use === 'withdrawal' ? 'Medication withdrawal until 2018-05-04' : null,
  })
}

/** Rows of an xlsx report, each as an array of cell values. */
async function xlsxRows(slug: string, range = RANGE) {
  const res = await request(app)
    .get(`/api/reports/${slug}?${range}&format=xlsx`)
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

const get = async (path: string) =>
  (await request(app).get(path).set('Authorization', adminToken())).body

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  normalCow = await createAnimal('US-NORMAL')
  const usedCow = await createAnimal('US-USED')
  calfOnlyCow = await createAnimal('US-CALF')
  const withdrawalCow = await createAnimal('US-WD')
  for (const date of DATES) {
    await milking(normalCow, date, 'morning', 10, null)
    await milking(usedCow, date, 'morning', 6, 'used')
    await milking(calfOnlyCow, date, 'morning', 4, 'calf')
    await milking(withdrawalCow, date, 'afternoon', 3, 'withdrawal')
  }
})

afterAll(() => db.destroy())

it('/milk-records/summary splits the day: given = usable + calf + withdrawal', async () => {
  const { sessions } = await get(`/api/milk-records/summary?date=${DATES[0]}`)
  expect(sessions.morning).toEqual({
    total: 20,
    discarded: 4,
    withdrawal: 0,
    calf: 4,
    taken_out: 0,
    usable: 16,
    count: 3,
  })
  expect(sessions.afternoon).toEqual({
    total: 3,
    discarded: 3,
    withdrawal: 3,
    calf: 0,
    taken_out: 0,
    usable: 0,
    count: 1,
  })
  expect(sessions.day).toEqual({
    total: 23,
    discarded: 7,
    withdrawal: 3,
    calf: 4,
    taken_out: 0,
    usable: 16,
    count: 4,
  })
})

it('milk-trends: total_litres is usable, given_litres all milk, avg per cow from given', async () => {
  const { months } = await get(`/api/analytics/milk-trends?${RANGE}`)
  expect(months).toHaveLength(1)
  expect(months[0]).toMatchObject({
    total_litres: USABLE,
    given_litres: GIVEN,
    record_count: 12,
    avg_per_cow: GIVEN / 4,
  })
})

it('wasted-milk splits withdrawal and calf; discarded stays the sum', async () => {
  const body = await get(`/api/analytics/wasted-milk?${RANGE}`)
  expect(body.months[0]).toMatchObject({
    discarded_litres: CALF + WITHDRAWAL,
    withdrawal_litres: WITHDRAWAL,
    calf_litres: CALF,
    discard_count: 6,
  })
  expect(body.total_discarded).toBe(CALF + WITHDRAWAL)
})

it('a discarded milking without a use counts as withdrawal', async () => {
  const cow = await createAnimal('US-OLD')
  await db('milk_records').insert({
    id: randomUUID(),
    farm_id: DEFAULT_FARM_ID,
    animal_id: cow,
    recorded_by: ADMIN_ID,
    session: 'morning',
    litres: 5,
    recording_date: '2018-06-10',
    milk_discarded: true,
  })
  const { months } = await get('/api/analytics/wasted-milk?from=2018-06-01&to=2018-06-30')
  expect(months[0]).toMatchObject({ discarded_litres: 5, withdrawal_litres: 5, calf_litres: 0 })
})

it('top and bottom producers still count calf milk (milk given)', async () => {
  const top = await get(`/api/analytics/top-producers?${RANGE}`)
  const calfCow = top.find((r: any) => r.id === calfOnlyCow)
  expect(calfCow).toMatchObject({ total_litres: CALF, avg_daily_litres: 4 })
})

it('daily KPIs count usable milk only', async () => {
  const today = farmClock().date
  const cow = await createAnimal('US-TODAY')
  const other = await createAnimal('US-TODAY-CALF')
  await milking(cow, today, 'morning', 11, 'used')
  await milking(other, today, 'morning', 7, 'calf')
  const kpis = await get('/api/analytics/daily-kpis')
  expect(kpis.litres_today).toBe(11)
  expect(kpis.cows_milked_today).toBe(2)
})

it('production report: usable milk only; a cow with only calf milk is not listed', async () => {
  const rows = await xlsxRows('milk-production')
  const header = rows.find((r) => r[0] === 'Tag #')!
  const col = (title: string) => header.indexOf(title)
  expect(col('Usable Litres')).toBeGreaterThan(-1)
  expect(col('Avg Usable / Day')).toBeGreaterThan(-1)
  const byTag = Object.fromEntries(rows.map((r) => [r[0], r]))
  expect(byTag['US-CALF']).toBeUndefined()
  expect(byTag['US-WD']).toBeUndefined()
  expect(byTag['US-NORMAL'][col('Usable Litres')]).toBe('30.00')
  expect(byTag['US-USED'][col('Usable Litres')]).toBe('18.00')
  expect(byTag.TOTAL[col('Usable Litres')]).toBe(USABLE.toFixed(2))
})

it('discarded and used milk report: withdrawal and calf sections with subtotals, then TOTAL', async () => {
  const rows = await xlsxRows('discarded-milk')
  expect(rows[1][0]).toBe('Discarded and Used Milk Report')
  const header = rows.find((r) => r[0] === 'Date')!
  const litres = header.indexOf('Litres')
  const reason = header.indexOf('Reason')
  const firsts = rows.map((r) => String(r[0]))
  const wdAt = firsts.indexOf('Medicine withdrawal')
  const calfAt = firsts.indexOf('Calf')
  expect(wdAt).toBeGreaterThan(-1)
  expect(calfAt).toBeGreaterThan(wdAt)

  const wdSub = rows.find((r) => r[0] === 'Medicine withdrawal: subtotal')!
  const calfSub = rows.find((r) => r[0] === 'Calf: subtotal')!
  const total = rows.find((r) => r[0] === 'TOTAL')!
  expect(wdSub[litres]).toBe(WITHDRAWAL.toFixed(2))
  expect(wdSub[reason]).toBe('3 records')
  expect(calfSub[litres]).toBe(CALF.toFixed(2))
  expect(total[litres]).toBe((CALF + WITHDRAWAL).toFixed(2))
  expect(total[reason]).toBe('6 records')

  const calfRows = rows.slice(calfAt + 1, rows.indexOf(calfSub))
  expect(calfRows).toHaveLength(3)
  for (const r of calfRows) expect(r[reason]).toBe('Calf')
  const wdRows = rows.slice(wdAt + 1, rows.indexOf(wdSub))
  for (const r of wdRows) expect(r[reason]).toBe('Medication withdrawal until 2018-05-04')
})

it('the PDF versions build too', async () => {
  for (const slug of ['discarded-milk', 'milk-production']) {
    const res = await request(app)
      .get(`/api/reports/${slug}?${RANGE}`)
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/pdf/)
  }
})

it('an empty period says so (no sections, no zero totals)', async () => {
  const rows = await xlsxRows('discarded-milk', 'from=1990-01-01&to=1990-01-31')
  expect(rows.map((r) => r[0])).toContain('No records in this period.')
  expect(rows.map((r) => r[0])).not.toContain('Calf')
})
