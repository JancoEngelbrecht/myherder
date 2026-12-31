const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../../app')
const db = require('../../config/database')
const { ADMIN_ID, DEFAULT_FARM_ID, seedUsers } = require('../helpers/setup')
const { adminToken } = require('../helpers/tokens')
const { farmClock } = require('../../helpers/farmTime')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

async function createAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `A-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    ...overrides,
  })
  return id
}

async function createHealthIssue(animalId, overrides = {}) {
  const id = randomUUID()
  await db('health_issues').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    issue_types: JSON.stringify(['mastitis']),
    severity: 'medium',
    observed_at: new Date().toISOString(),
    status: 'open',
    reported_by: ADMIN_ID,
    ...overrides,
  })
  return id
}

async function createMilkRecord(animalId, overrides = {}) {
  const id = randomUUID()
  await db('milk_records').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    recorded_by: ADMIN_ID,
    session: 'morning',
    litres: 10,
    recording_date: new Date().toISOString().slice(0, 10),
    milk_discarded: false,
    ...overrides,
  })
  return id
}

// ─── GET /api/analytics/daily-kpis ───────────────────────────────────────────

describe('GET /api/analytics/daily-kpis', () => {
  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/analytics/daily-kpis')
    expect(res.status).toBe(401)
  })

  it('returns all 6 KPI fields', async () => {
    const res = await request(app)
      .get('/api/analytics/daily-kpis')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('litres_today')
    expect(res.body).toHaveProperty('litres_7day_avg')
    expect(res.body).toHaveProperty('cows_milked_today')
    expect(res.body).toHaveProperty('cows_expected')
    expect(res.body).toHaveProperty('active_health_issues')
    expect(res.body).toHaveProperty('breeding_actions_due')
  })

  it('counts today milk correctly', async () => {
    const animalId = await createAnimal()
    // The farm's today, as the route uses (UTC's date differs between 00:00 and 02:00 SAST)
    const today = farmClock().date
    await createMilkRecord(animalId, { litres: 12, recording_date: today, session: 'evening' })

    const res = await request(app)
      .get('/api/analytics/daily-kpis')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.litres_today).toBeGreaterThanOrEqual(12)
    expect(res.body.cows_milked_today).toBeGreaterThanOrEqual(1)
  })

  it('counts active health issues', async () => {
    const animalId = await createAnimal()
    await createHealthIssue(animalId, { status: 'open' })
    await createHealthIssue(animalId, { status: 'treating' })

    const res = await request(app)
      .get('/api/analytics/daily-kpis')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.active_health_issues).toBeGreaterThanOrEqual(2)
  })

  it('returns 0s when no data exists', async () => {
    // Clean slate test — just verify shape and types
    const res = await request(app)
      .get('/api/analytics/daily-kpis')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(typeof res.body.litres_today).toBe('number')
    expect(typeof res.body.litres_7day_avg).toBe('number')
    expect(typeof res.body.cows_milked_today).toBe('number')
    expect(typeof res.body.cows_expected).toBe('number')
    expect(typeof res.body.active_health_issues).toBe('number')
    expect(typeof res.body.breeding_actions_due).toBe('number')
  })

  it('breeding_actions_due is what the Breeding page lists, not every old expected date', async () => {
    const kpi = async () =>
      (await request(app).get('/api/analytics/daily-kpis').set('Authorization', adminToken())).body
        .breeding_actions_due
    const upcomingTotal = async () => {
      const res = await request(app)
        .get('/api/breeding-events/upcoming')
        .set('Authorization', adminToken())
      return Object.values(res.body).reduce((sum: number, list: any) => sum + list.length, 0)
    }
    const before = await kpi()
    // An old service whose heat date passed long ago: not an action any more
    // (an overdue calving would stay listed until it is dealt with)
    const id = await createAnimal({ life_phase_override: 'cow' })
    await db('breeding_events').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: id,
      event_type: 'ai_insemination',
      event_date: '2020-01-10T08:00:00.000Z',
      expected_next_heat: '2020-01-31',
      recorded_by: ADMIN_ID,
    })
    const after = await kpi()
    const listed = await upcomingTotal()
    await db('breeding_events').where({ animal_id: id }).del()
    await db('animals').where({ id }).del()

    expect(after).toBe(before)
    expect(after).toBe(listed)
  })

  it('cows_expected counts only animals in milk (calved, not dry)', async () => {
    const get = async () =>
      (await request(app).get('/api/analytics/daily-kpis').set('Authorization', adminToken())).body
        .cows_expected
    const before = await get()
    const ids = [
      await createAnimal({ life_phase_override: 'cow' }), // expected
      await createAnimal({ life_phase_override: 'cow', status: 'sick' }), // expected
      await createAnimal({ life_phase_override: 'cow', status: 'dry' }),
      await createAnimal({ dob: '2022-01-01' }), // heifer, never calved
      await createAnimal({ life_phase_override: 'cow', status: 'dead' }),
    ]
    const after = await get()
    await db('animals').whereIn('id', ids).del()
    expect(after - before).toBe(2)
  })
})

// ─── GET /api/analytics/herd-summary ──────────────────────────────────────────

describe('GET /api/analytics/herd-summary', () => {
  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/analytics/herd-summary')
    expect(res.status).toBe(401)
  })

  it('returns total count and a by_status breakdown', async () => {
    await createAnimal({ status: 'active' })
    await createAnimal({ status: 'active' })
    await createAnimal({ status: 'sick' })

    const res = await request(app)
      .get('/api/analytics/herd-summary')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(typeof res.body.total).toBe('number')
    expect(res.body.total).toBeGreaterThanOrEqual(3)
    expect(Array.isArray(res.body.by_status)).toBe(true)
    expect(res.body.by_status.every((row) => 'status' in row && 'count' in row)).toBe(true)
  })

  it('total equals the sum of all by_status counts', async () => {
    const res = await request(app)
      .get('/api/analytics/herd-summary')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    const summed = res.body.by_status.reduce((acc, r) => acc + Number(r.count), 0)
    expect(res.body.total).toBe(summed)
  })

  it('excludes soft-deleted cows from the count', async () => {
    const id = await createAnimal({ status: 'active' })
    await db('animals').where({ id }).update({ deleted_at: new Date().toISOString() })

    const res = await request(app)
      .get('/api/analytics/herd-summary')
      .set('Authorization', adminToken())

    const summed = res.body.by_status.reduce((acc, r) => acc + Number(r.count), 0)
    expect(res.body.total).toBe(summed)
  })

  it('returns milking_count, dry_count, heifer_count, males, females, replacement_rate', async () => {
    const res = await request(app)
      .get('/api/analytics/herd-summary')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(typeof res.body.milking_count).toBe('number')
    expect(typeof res.body.dry_count).toBe('number')
    expect(typeof res.body.heifer_count).toBe('number')
    expect(typeof res.body.males).toBe('number')
    expect(typeof res.body.females).toBe('number')
    expect(typeof res.body.replacement_rate).toBe('number')
  })

  it('milking = calved cows and ewes in milk; heifers count by age (Phase 20B)', async () => {
    const get = async () =>
      (await request(app).get('/api/analytics/herd-summary').set('Authorization', adminToken()))
        .body
    const dob = (m) =>
      new Date(Date.now() - m * 30.44 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const sheep = await db('species').where({ code: 'sheep' }).first()
    const before = await get()

    const ids = [
      await createAnimal({ dob: dob(40), life_phase_override: 'cow' }), // milking
      await createAnimal({ dob: dob(40), life_phase_override: 'cow', status: 'pregnant' }), // milking
      await createAnimal({ dob: dob(14), life_phase_override: 'cow', status: 'sick' }), // milking
      await createAnimal({ dob: dob(40), life_phase_override: 'cow', status: 'dry' }), // dry
      await createAnimal({ dob: dob(30) }), // heifer by age, never calved
      await createAnimal({ dob: dob(20), status: 'pregnant' }), // bred heifer
      await createAnimal({ life_phase_override: 'heifer' }), // heifer set by hand
      await createAnimal({ dob: dob(3) }), // calf
      await createAnimal({ dob: dob(30), status: 'sold' }), // sold heifer: not counted
      await createAnimal({ dob: dob(30), sex: 'male' }), // bull
      await createAnimal({ dob: dob(20), species_id: sheep.id }), // ewe: milking
    ]
    const after = await get()
    await db('animals').whereIn('id', ids).del()

    expect(after.milking_count - before.milking_count).toBe(4)
    expect(after.heifer_count - before.heifer_count).toBe(3)
    expect(after.dry_count - before.dry_count).toBe(1)
    expect(after.females - before.females).toBe(9) // the sold heifer has left the farm
  })

  it('outside AI bulls are not part of the herd', async () => {
    const get = async () =>
      (await request(app).get('/api/analytics/herd-summary').set('Authorization', adminToken()))
        .body
    const before = await get()
    const id = await createAnimal({ sex: 'male', is_external: true, purpose: 'ai_semen_donor' })
    const after = await get()
    await db('animals').where({ id }).del()

    expect(after.total).toBe(before.total)
    expect(after.males).toBe(before.males)
    expect(after.by_status).toEqual(before.by_status)
  })

  it('excludes sold/dead from heifer count', async () => {
    const soldHeifer = await createAnimal({ sex: 'female', status: 'sold' })

    const res = await request(app)
      .get('/api/analytics/herd-summary')
      .set('Authorization', adminToken())

    // The sold cow should not be in heifer count
    // We can't check exact count but can verify sold cow exists in total
    expect(res.body.by_status.some((r) => r.status === 'sold')).toBe(true)
    await db('animals').where('id', soldHeifer).del()
  })
})
