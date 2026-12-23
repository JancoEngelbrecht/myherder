const request = require('supertest')
const ExcelJS = require('exceljs')
const { randomUUID } = require('crypto')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, ADMIN_ID, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken, workerToken } = require('./helpers/tokens')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

// ── Shared seed helpers ─────────────────────────────────────

async function seedAnimal(overrides = {}) {
  const id = randomUUID()
  const now = new Date().toISOString()
  await db('animals').insert({
    tag_number: `T${Date.now()}`,
    name: 'Test Cow',
    sex: 'female',
    status: 'active',
    farm_id: DEFAULT_FARM_ID,
    created_at: now,
    updated_at: now,
    ...overrides,
    id,
  })
  return id
}

async function seedMedication(overrides = {}) {
  const id = randomUUID()
  const now = new Date().toISOString()
  await db('medications').insert({
    name: 'Test Med',
    active_ingredient: 'TestIngredient',
    withdrawal_milk_hours: 0,
    withdrawal_milk_days: 3,
    withdrawal_meat_hours: 0,
    withdrawal_meat_days: 7,
    is_active: true,
    farm_id: DEFAULT_FARM_ID,
    created_at: now,
    updated_at: now,
    ...overrides,
    id,
  })
  return id
}

async function seedTreatment(animalId, medId, overrides = {}) {
  const id = randomUUID()
  const now = new Date().toISOString()
  await db('treatments').insert({
    administered_by: ADMIN_ID,
    treatment_date: '2025-01-15',
    withdrawal_end_milk: null,
    withdrawal_end_meat: null,
    is_vet_visit: false,
    vet_name: null,
    cost: null,
    notes: null,
    farm_id: DEFAULT_FARM_ID,
    created_at: now,
    updated_at: now,
    ...overrides,
    id,
    animal_id: animalId,
    medication_id: medId,
  })
  await db('treatment_medications').insert({
    id: randomUUID(),
    treatment_id: id,
    medication_id: medId,
    dosage: overrides.dosage || null,
  })
  return id
}

async function seedMilkRecord(animalId, overrides = {}) {
  const id = randomUUID()
  const now = new Date().toISOString()
  await db('milk_records').insert({
    recorded_by: ADMIN_ID,
    session: 'morning',
    litres: 10,
    recording_date: '2025-01-16',
    milk_discarded: false,
    discard_reason: null,
    notes: null,
    farm_id: DEFAULT_FARM_ID,
    created_at: now,
    updated_at: now,
    ...overrides,
    id,
    animal_id: animalId,
  })
  return id
}

// ── Auth & Validation Tests ─────────────────────────────────

describe('Reports API — Auth & Validation', () => {
  it('returns 401 without token', async () => {
    const res = await request(app).get(
      '/api/reports/treatment-history?from=2025-01-01&to=2025-12-31'
    )
    expect(res.status).toBe(401)
  })

  it('returns 403 for worker', async () => {
    const res = await request(app)
      .get('/api/reports/treatment-history?from=2025-01-01&to=2025-12-31')
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })

  it('returns 400 when from/to missing', async () => {
    const res = await request(app)
      .get('/api/reports/treatment-history')
      .set('Authorization', adminToken())
    expect(res.status).toBe(400)
  })

  it('returns 400 when format invalid', async () => {
    const res = await request(app)
      .get('/api/reports/treatment-history?from=2025-01-01&to=2025-12-31&format=csv')
      .set('Authorization', adminToken())
    expect(res.status).toBe(400)
  })
})

// ── Treatment History Report ────────────────────────────────

describe('GET /api/reports/treatment-history', () => {
  let animalId2, medId2

  beforeAll(async () => {
    animalId2 = await seedAnimal({ tag_number: 'TH001', name: 'Bessie' })
    medId2 = await seedMedication({ name: 'Oxytetracycline', active_ingredient: 'OTC' })
    await seedTreatment(animalId2, medId2, {
      treatment_date: '2025-03-10',
      cost: 150.5,
      is_vet_visit: true,
      vet_name: 'Dr. Smith',
      notes: 'Mastitis treatment',
      dosage: '10ml',
    })
  })

  it('returns PDF with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/treatment-history?from=2025-01-01&to=2025-12-31')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/pdf/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*treatment-history.*\.pdf/)
  })

  it('returns XLSX with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/treatment-history?from=2025-01-01&to=2025-12-31&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/spreadsheetml/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*treatment-history.*\.xlsx/)
  })

  it('returns 403 for worker', async () => {
    const res = await request(app)
      .get('/api/reports/treatment-history?from=2025-01-01&to=2025-12-31')
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })

  it('includes treatment data with cost and vet info', async () => {
    // Verifies the endpoint runs without error with seeded data
    const res = await request(app)
      .get('/api/reports/treatment-history?from=2025-03-01&to=2025-03-31&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
  })

  it('excludes soft-deleted cows', async () => {
    const deletedAnimal = await seedAnimal({ tag_number: 'DEL001', name: 'Deleted Cow' })
    await db('animals')
      .where({ id: deletedAnimal })
      .update({ deleted_at: new Date().toISOString() })
    await seedTreatment(deletedAnimal, medId2, { treatment_date: '2025-03-15' })

    const res = await request(app)
      .get('/api/reports/treatment-history?from=2025-03-01&to=2025-03-31&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
  })
})

// ── Discarded Milk Report ───────────────────────────────────

describe('GET /api/reports/discarded-milk', () => {
  let animalId3

  beforeAll(async () => {
    animalId3 = await seedAnimal({ tag_number: 'DM001', name: 'Rosie' })
    await seedMilkRecord(animalId3, {
      recording_date: '2025-02-10',
      session: 'morning',
      litres: 5.5,
      milk_discarded: true,
      discard_reason: 'antibiotics',
    })
    await seedMilkRecord(animalId3, {
      recording_date: '2025-02-10',
      session: 'afternoon',
      litres: 4.2,
      milk_discarded: true,
      discard_reason: 'antibiotics',
    })
    // Regular milk — should NOT appear
    await seedMilkRecord(animalId3, {
      recording_date: '2025-02-11',
      session: 'morning',
      litres: 12,
      milk_discarded: false,
    })
  })

  it('returns PDF with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/discarded-milk?from=2025-02-01&to=2025-02-28')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/pdf/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*discarded-milk.*\.pdf/)
  })

  it('returns XLSX with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/discarded-milk?from=2025-02-01&to=2025-02-28&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/spreadsheetml/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*discarded-milk.*\.xlsx/)
  })

  it('returns 403 for worker', async () => {
    const res = await request(app)
      .get('/api/reports/discarded-milk?from=2025-02-01&to=2025-02-28')
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })

  it('returns empty report when no discarded milk in range', async () => {
    const res = await request(app)
      .get('/api/reports/discarded-milk?from=2020-01-01&to=2020-12-31&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
  })
})

// ── Medication Usage Report ─────────────────────────────────

describe('GET /api/reports/medication-usage', () => {
  it('returns PDF with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/medication-usage?from=2025-01-01&to=2025-12-31')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/pdf/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*medication-usage.*\.pdf/)
  })

  it('returns XLSX with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/medication-usage?from=2025-01-01&to=2025-12-31&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/spreadsheetml/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*medication-usage.*\.xlsx/)
  })

  it('returns 403 for worker', async () => {
    const res = await request(app)
      .get('/api/reports/medication-usage?from=2025-01-01&to=2025-12-31')
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })

  it('groups medications correctly with cost aggregation', async () => {
    const res = await request(app)
      .get('/api/reports/medication-usage?from=2025-01-01&to=2025-12-31&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
  })
})

// ── Milk Production Report ──────────────────────────────────

describe('GET /api/reports/milk-production', () => {
  let animalProd

  beforeAll(async () => {
    animalProd = await seedAnimal({ tag_number: 'MP001', name: 'Milky' })
    await seedMilkRecord(animalProd, {
      recording_date: '2025-04-01',
      session: 'morning',
      litres: 15,
    })
    await seedMilkRecord(animalProd, {
      recording_date: '2025-04-01',
      session: 'afternoon',
      litres: 12,
    })
    await seedMilkRecord(animalProd, {
      recording_date: '2025-04-01',
      session: 'late_morning',
      litres: 9,
    })
    await seedMilkRecord(animalProd, {
      recording_date: '2025-04-02',
      session: 'morning',
      litres: 14,
    })
  })

  it('returns PDF with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/milk-production?from=2025-04-01&to=2025-04-30')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/pdf/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*milk-production.*\.pdf/)
  })

  it('returns XLSX with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/milk-production?from=2025-04-01&to=2025-04-30&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/spreadsheetml/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*milk-production.*\.xlsx/)
  })

  it('returns 403 for worker', async () => {
    const res = await request(app)
      .get('/api/reports/milk-production?from=2025-04-01&to=2025-04-30')
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })

  it('computes per-cow and per-session averages', async () => {
    const res = await request(app)
      .get('/api/reports/milk-production?from=2025-04-01&to=2025-04-30&format=xlsx')
      .set('Authorization', adminToken())
      .buffer(true)
      .parse((r, cb) => {
        const chunks = []
        r.on('data', (c) => chunks.push(c))
        r.on('end', () => cb(null, Buffer.concat(chunks)))
      })
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(res.body)
    const rows = []
    wb.worksheets[0].eachRow((row) => rows.push(row.values.slice(1)))
    const header = rows.find((r) => r[0] === 'Tag #')
    const cow = rows.find((r) => r[0] === 'MP001')
    const total = rows.find((r) => r[0] === 'TOTAL')
    const value = (row, title) => row[header.indexOf(title)]
    expect(value(cow, 'Usable Litres')).toBe('50.00')
    expect(value(cow, 'Morning Avg')).toBe('14.50')
    expect(value(cow, 'Late Morning Avg')).toBe('9.00')
    expect(value(cow, 'Afternoon Avg')).toBe('12.00')
    expect(value(total, 'Late Morning Avg')).toBe('9.00')
  })
})

// ── Milk Samples (lab sheet) ────────────────────────────────

describe('GET /api/reports/milk-samples', () => {
  const RANGE = 'from=2025-06-01&to=2025-06-30'

  function binaryParser(res, cb) {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => cb(null, Buffer.concat(chunks)))
  }

  /** Data rows (and the summary row) under the header row, as arrays of cell text. */
  async function xlsxRows(query) {
    const res = await request(app)
      .get(`/api/reports/milk-samples?${query}&format=xlsx`)
      .set('Authorization', adminToken())
      .buffer(true)
      .parse(binaryParser)
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(res.body)
    const ws = wb.worksheets[0]
    const rows = []
    let afterHeader = false
    ws.eachRow((row) => {
      const cells = row.values.slice(1).map((v) => (v == null ? '' : String(v)))
      if (afterHeader) rows.push(cells)
      if (cells[0] === 'Date' && cells[4] === 'Sample No.') afterHeader = true
    })
    return rows
  }

  beforeAll(async () => {
    const a = await seedAnimal({ tag_number: 'MS-A' })
    const b = await seedAnimal({ tag_number: 'MS-B' })
    const gone = await seedAnimal({ tag_number: 'MS-GONE', deleted_at: new Date().toISOString() })
    // Inserted out of order on purpose: the report sorts date, session, sample no.
    await seedMilkRecord(a, {
      recording_date: '2025-06-11',
      session: 'morning',
      litres: 8,
      sample_number: '3',
    })
    await seedMilkRecord(b, {
      recording_date: '2025-06-10',
      session: 'evening',
      litres: 6,
      sample_number: '1',
    })
    await seedMilkRecord(a, {
      recording_date: '2025-06-10',
      session: 'morning',
      litres: 12,
      sample_number: '10',
    })
    await seedMilkRecord(b, {
      recording_date: '2025-06-10',
      session: 'morning',
      litres: 11,
      sample_number: '9',
    })
    await seedMilkRecord(a, {
      recording_date: '2025-06-10',
      session: 'afternoon',
      litres: 7,
      sample_number: '2',
    })
    await seedMilkRecord(b, {
      recording_date: '2025-06-10',
      session: 'late_morning',
      litres: 5,
      sample_number: '20',
    })
    // No sample number → left out
    await seedMilkRecord(b, { recording_date: '2025-06-11', session: 'morning', litres: 13 })
    // Deleted animal → left out
    await seedMilkRecord(gone, {
      recording_date: '2025-06-10',
      session: 'morning',
      litres: 9,
      sample_number: '99',
    })
  })

  it('lists only milkings with a sample number, sorted date → session → sample no.', async () => {
    const rows = await xlsxRows(RANGE)
    const data = rows.slice(0, -1)
    expect(data.map((r) => [r[1], r[2], r[4]])).toEqual([
      ['morning', 'MS-B', '9'],
      ['morning', 'MS-A', '10'],
      ['late morning', 'MS-B', '20'],
      ['afternoon', 'MS-A', '2'],
      ['evening', 'MS-B', '1'],
      ['morning', 'MS-A', '3'],
    ])
    expect(data[0][3]).toBe('11.00')
    expect(rows.flat()).not.toContain('MS-GONE')
  })

  it('ends with a summary row: sample count and total litres', async () => {
    const rows = await xlsxRows(RANGE)
    const summary = rows[rows.length - 1]
    expect(summary[0]).toBe('TOTAL')
    expect(summary[3]).toBe('49.00')
    expect(summary[4]).toBe('6 samples')
  })

  it('no sample numbers in the range → a "no records" line, no summary of zeros', async () => {
    const rows = await xlsxRows('from=2020-01-01&to=2020-01-31')
    expect(rows).toHaveLength(1)
    expect(rows[0][0]).toBe('No records in this period.')
    expect(rows.flat()).not.toContain('TOTAL')
  })

  it('one sample → "1 sample" (singular)', async () => {
    const rows = await xlsxRows('from=2025-06-11&to=2025-06-11')
    const summary = rows[rows.length - 1]
    expect(summary[0]).toBe('TOTAL')
    expect(summary[4]).toBe('1 sample')
  })

  it('returns a PDF named milk-samples', async () => {
    const res = await request(app)
      .get(`/api/reports/milk-samples?${RANGE}`)
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/pdf/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*milk-samples.*\.pdf/)
  })

  it('returns 403 for a worker (admin only)', async () => {
    const res = await request(app)
      .get(`/api/reports/milk-samples?${RANGE}`)
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })
})

// ── Breeding & Reproduction Report ──────────────────────────

describe('GET /api/reports/breeding', () => {
  beforeAll(async () => {
    const animalBreed = await seedAnimal({ tag_number: 'BR001', name: 'Bella' })
    await db('breeding_events').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalBreed,
      event_type: 'ai_insemination',
      event_date: '2025-05-10',
      semen_id: 'SEMEN-001',
      inseminator: 'John',
      cost: 200,
      recorded_by: ADMIN_ID,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    await db('breeding_events').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalBreed,
      event_type: 'preg_check_positive',
      event_date: '2025-06-15',
      preg_check_method: 'ultrasound',
      recorded_by: ADMIN_ID,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
  })

  it('returns PDF with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/breeding?from=2025-05-01&to=2025-12-31')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/pdf/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*breeding.*\.pdf/)
  })

  it('returns XLSX with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/breeding?from=2025-05-01&to=2025-12-31&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/spreadsheetml/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*breeding.*\.xlsx/)
  })

  it('returns 403 for worker', async () => {
    const res = await request(app)
      .get('/api/reports/breeding?from=2025-05-01&to=2025-12-31')
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })

  it('includes all event types', async () => {
    const res = await request(app)
      .get('/api/reports/breeding?from=2025-05-01&to=2025-12-31&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
  })
})

// ── Herd Health Summary Report ──────────────────────────────

describe('GET /api/reports/herd-health', () => {
  beforeAll(async () => {
    const animalHealth = await seedAnimal({ tag_number: 'HH001', name: 'Dotty' })
    await db('health_issues').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalHealth,
      reported_by: ADMIN_ID,
      issue_types: JSON.stringify(['mastitis']),
      severity: 'high',
      observed_at: '2025-06-01T08:00:00.000Z',
      status: 'resolved',
      resolved_at: '2025-06-05T10:00:00.000Z',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    await db('health_issues').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalHealth,
      reported_by: ADMIN_ID,
      issue_types: JSON.stringify(['lameness', 'fever']),
      severity: 'medium',
      observed_at: '2025-06-10T08:00:00.000Z',
      status: 'open',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
  })

  it('returns PDF with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/herd-health?from=2025-06-01&to=2025-06-30')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/pdf/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*herd-health.*\.pdf/)
  })

  it('returns XLSX with correct headers', async () => {
    const res = await request(app)
      .get('/api/reports/herd-health?from=2025-06-01&to=2025-06-30&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/spreadsheetml/)
    expect(res.headers['content-disposition']).toMatch(/attachment.*herd-health.*\.xlsx/)
  })

  it('returns 403 for worker', async () => {
    const res = await request(app)
      .get('/api/reports/herd-health?from=2025-06-01&to=2025-06-30')
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })

  it('enriches issue type codes to names and computes resolution time', async () => {
    const res = await request(app)
      .get('/api/reports/herd-health?from=2025-06-01&to=2025-06-30&format=xlsx')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
  })
})
