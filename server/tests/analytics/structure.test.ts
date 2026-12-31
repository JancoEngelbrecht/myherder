const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../../app')
const db = require('../../config/database')
const { DEFAULT_FARM_ID, seedUsers } = require('../helpers/setup')
const { adminToken } = require('../helpers/tokens')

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

// ─── GET /api/analytics/age-distribution ─────────────────────────────────────

describe('GET /api/analytics/age-distribution', () => {
  it('returns brackets array, total, males, and females', async () => {
    const res = await request(app)
      .get('/api/analytics/age-distribution')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('brackets')
    expect(res.body).toHaveProperty('total')
    expect(res.body).toHaveProperty('males')
    expect(res.body).toHaveProperty('females')
    expect(Array.isArray(res.body.brackets)).toBe(true)
    expect(res.body.brackets.length).toBe(6) // 5 age brackets + Unknown
  })

  it('excludes deleted cows', async () => {
    await createAnimal({ deleted_at: new Date().toISOString() })
    const beforeRes = await request(app)
      .get('/api/analytics/age-distribution')
      .set('Authorization', adminToken())

    // Create a non-deleted cow and verify count increases
    await createAnimal({ dob: '2024-01-01' })
    const afterRes = await request(app)
      .get('/api/analytics/age-distribution')
      .set('Authorization', adminToken())

    expect(afterRes.body.total).toBeGreaterThan(beforeRes.body.total)
  })

  it('puts cows with null dob in Unknown bracket', async () => {
    await createAnimal({ dob: null })

    const res = await request(app)
      .get('/api/analytics/age-distribution')
      .set('Authorization', adminToken())

    const unknown = res.body.brackets.find((b) => b.label === 'Unknown')
    expect(unknown).toBeDefined()
    expect(unknown.count).toBeGreaterThanOrEqual(1)
  })

  it('includes males and females per bracket', async () => {
    await createAnimal({ sex: 'male', dob: '2024-01-01' })
    await createAnimal({ sex: 'female', dob: '2024-01-01' })

    const res = await request(app)
      .get('/api/analytics/age-distribution')
      .set('Authorization', adminToken())

    for (const bracket of res.body.brackets) {
      expect(typeof bracket.males).toBe('number')
      expect(typeof bracket.females).toBe('number')
      expect(bracket.males + bracket.females).toBe(bracket.count)
    }
  })
})

describe('the herd on the farm today', () => {
  it('age and breed charts leave out sold, dead and outside AI bulls', async () => {
    const get = async (path) =>
      (await request(app).get(`/api/analytics/${path}`).set('Authorization', adminToken())).body
        .total
    const [ageBefore, breedBefore] = [await get('age-distribution'), await get('breed-composition')]
    const ids = [
      await createAnimal({ status: 'dead', dob: '2010-01-01' }),
      await createAnimal({ status: 'sold', dob: '2015-01-01' }),
      await createAnimal({ sex: 'male', is_external: true, purpose: 'ai_semen_donor' }),
    ]
    const [ageMid, breedMid] = [await get('age-distribution'), await get('breed-composition')]
    ids.push(await createAnimal({ dob: '2024-01-01' }))
    const [ageAfter, breedAfter] = [await get('age-distribution'), await get('breed-composition')]
    await db('animals').whereIn('id', ids).del()

    expect(ageMid).toBe(ageBefore)
    expect(breedMid).toBe(breedBefore)
    expect(ageAfter).toBe(ageBefore + 1)
    expect(breedAfter).toBe(breedBefore + 1)
  })
})

// ─── GET /api/analytics/breed-composition ────────────────────────────────────

describe('GET /api/analytics/breed-composition', () => {
  it('returns breeds array and total', async () => {
    const res = await request(app)
      .get('/api/analytics/breed-composition')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('breeds')
    expect(res.body).toHaveProperty('total')
    expect(Array.isArray(res.body.breeds)).toBe(true)
  })

  it('groups cows without breed as Unassigned', async () => {
    await createAnimal({ breed_type_id: null })

    const res = await request(app)
      .get('/api/analytics/breed-composition')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    const unassigned = res.body.breeds.find((b) => b.name === 'Unassigned')
    expect(unassigned).toBeDefined()
    expect(unassigned.count).toBeGreaterThanOrEqual(1)
    expect(unassigned.code).toBeNull()
  })
})

// ─── GET /api/analytics/mortality-rate ───────────────────────────────────────

describe('GET /api/analytics/mortality-rate', () => {
  it('returns months array, total_lost, and avg_rate_pct', async () => {
    const res = await request(app)
      .get('/api/analytics/mortality-rate')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('months')
    expect(res.body).toHaveProperty('total_lost')
    expect(res.body).toHaveProperty('avg_rate_pct')
    expect(Array.isArray(res.body.months)).toBe(true)
    expect(typeof res.body.total_lost).toBe('number')
    expect(typeof res.body.avg_rate_pct).toBe('number')
  })

  it('rate = animals lost in the month / animals on the farm that month', async () => {
    const ids = [
      await createAnimal({ created_at: '2018-01-05 08:00:00' }),
      await createAnimal({ created_at: '2018-01-05 08:00:00' }),
      await createAnimal({ created_at: '2018-01-05 08:00:00' }),
      await createAnimal({
        created_at: '2018-01-05 08:00:00',
        status: 'dead',
        status_changed_at: '2018-02-10 08:00:00',
      }),
      await createAnimal({
        created_at: '2018-01-05 08:00:00',
        sex: 'male',
        is_external: true,
        status: 'dead',
        status_changed_at: '2018-02-11 08:00:00',
      }),
    ]
    const res = await request(app)
      .get('/api/analytics/mortality-rate?from=2018-02-01&to=2018-02-28')
      .set('Authorization', adminToken())
    await db('animals').whereIn('id', ids).del()

    expect(res.body.months).toEqual([{ month: '2018-02', sold: 0, dead: 1, rate_pct: 25 }])
  })

  it('returns empty months for empty date range', async () => {
    const res = await request(app)
      .get('/api/analytics/mortality-rate?from=1990-01-01&to=1990-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.months).toEqual([])
    expect(res.body.total_lost).toBe(0)
    expect(res.body.avg_rate_pct).toBe(0)
  })
})

// ─── GET /api/analytics/herd-size-trend ──────────────────────────────────────

describe('GET /api/analytics/herd-size-trend', () => {
  it('returns months array with total per month', async () => {
    const res = await request(app)
      .get('/api/analytics/herd-size-trend')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('months')
    expect(Array.isArray(res.body.months)).toBe(true)

    if (res.body.months.length > 0) {
      const m = res.body.months[0]
      expect(m).toHaveProperty('month')
      expect(m).toHaveProperty('total')
      expect(m.month).toMatch(/^\d{4}-\d{2}$/)
      expect(typeof m.total).toBe('number')
    }
  })

  it('respects date range filter', async () => {
    const res = await request(app)
      .get('/api/analytics/herd-size-trend?from=2025-01-01&to=2025-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    // Should have 12 months in the range
    expect(res.body.months.length).toBe(12)
    for (const m of res.body.months) {
      expect(m.month).toMatch(/^2025-/)
    }
  })

  it('counts the animals on the farm at each month end: removals come off, deleted never count', async () => {
    const trend = async () =>
      (
        await request(app)
          .get('/api/analytics/herd-size-trend?from=2019-01-01&to=2019-06-30')
          .set('Authorization', adminToken())
      ).body.months
    const before = await trend()
    const ids = [
      await createAnimal({ created_at: '2019-01-10 08:00:00' }), // stays
      await createAnimal({
        created_at: '2019-01-12 08:00:00',
        status: 'dead',
        status_changed_at: '2019-03-05 08:00:00',
      }), // gone from March
      await createAnimal({
        created_at: '2019-02-01 08:00:00',
        status: 'sold',
        status_changed_at: '2019-04-20 08:00:00',
      }),
      await createAnimal({ created_at: '2019-01-15 08:00:00', deleted_at: '2019-05-01 08:00:00' }),
      await createAnimal({ created_at: '2019-01-15 08:00:00', sex: 'male', is_external: true }),
    ]
    const after = await trend()
    await db('animals').whereIn('id', ids).del()

    const added = after.map((m, i) => m.total - before[i].total)
    // Jan: 2 · Feb: 3 · Mar: 2 (one died) · Apr: 1 (one sold) · May, Jun: 1
    expect(added).toEqual([2, 3, 2, 1, 1, 1])
  })
})

// ─── GET /api/analytics/herd-turnover ────────────────────────────────────────

describe('GET /api/analytics/herd-turnover', () => {
  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/analytics/herd-turnover')
    expect(res.status).toBe(401)
  })

  it('returns months with additions, removals, net and totals', async () => {
    const res = await request(app)
      .get('/api/analytics/herd-turnover')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('months')
    expect(res.body).toHaveProperty('total_additions')
    expect(res.body).toHaveProperty('total_removals')
    expect(Array.isArray(res.body.months)).toBe(true)
    expect(typeof res.body.total_additions).toBe('number')
    expect(typeof res.body.total_removals).toBe('number')

    if (res.body.months.length > 0) {
      const m = res.body.months[0]
      expect(m).toHaveProperty('month')
      expect(m).toHaveProperty('additions')
      expect(m).toHaveProperty('removals')
      expect(m).toHaveProperty('net')
      expect(m.net).toBe(m.additions - m.removals)
    }
  })

  it('respects date range filter', async () => {
    const res = await request(app)
      .get('/api/analytics/herd-turnover?from=1990-01-01&to=1990-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.months).toEqual([])
    expect(res.body.total_additions).toBe(0)
    expect(res.body.total_removals).toBe(0)
  })

  it('counts sold/dead cows as removals', async () => {
    const now = new Date()
    // UTC year: the removal is dated by its UTC timestamp (a local year differs around New Year)
    const from = `${now.getUTCFullYear()}-01-01`
    const to = `${now.getUTCFullYear()}-12-31`

    await createAnimal({ status: 'sold', updated_at: now.toISOString() })

    const res = await request(app)
      .get(`/api/analytics/herd-turnover?from=${from}&to=${to}`)
      .set('Authorization', adminToken())

    expect(res.body.total_removals).toBeGreaterThanOrEqual(1)
  })
})
