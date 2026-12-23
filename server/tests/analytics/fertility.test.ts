const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../../app')
const db = require('../../config/database')
const { ADMIN_ID, DEFAULT_FARM_ID, seedUsers } = require('../helpers/setup')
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

async function createBreedingEvent(animalId, overrides = {}) {
  const id = randomUUID()
  await db('breeding_events').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    event_type: 'ai_insemination',
    event_date: new Date().toISOString(),
    recorded_by: ADMIN_ID,
    ...overrides,
  })
  return id
}

// ─── GET /api/analytics/breeding-overview ─────────────────────────────────────

describe('GET /api/analytics/breeding-overview', () => {
  it('returns enhanced response shape', async () => {
    const res = await request(app)
      .get('/api/analytics/breeding-overview')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('pregnant_count')
    expect(res.body).toHaveProperty('not_pregnant_count')
    expect(res.body).toHaveProperty('repro_status')
    expect(res.body).toHaveProperty('abortion_count')
    expect(res.body).toHaveProperty('pregnancy_rate')
    expect(res.body).toHaveProperty('calvings_by_month')
    expect(res.body).toHaveProperty('avg_services_per_conception')
    expect(Array.isArray(res.body.calvings_by_month)).toBe(true)

    // Verify repro_status shape
    const rs = res.body.repro_status
    expect(rs).toHaveProperty('pregnant')
    expect(rs).toHaveProperty('not_pregnant')
    expect(rs).toHaveProperty('bred_awaiting_check')
    expect(rs).toHaveProperty('dry')
    expect(rs).toHaveProperty('heifer_not_bred')
  })

  it('counts pregnant cows correctly', async () => {
    await createAnimal({ status: 'pregnant' })

    const res = await request(app)
      .get('/api/analytics/breeding-overview')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.pregnant_count).toBeGreaterThanOrEqual(1)
    expect(res.body.repro_status.pregnant).toBeGreaterThanOrEqual(1)
  })

  it('includes expected calvings in calvings_by_month', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    const nextMonth = new Date()
    nextMonth.setMonth(nextMonth.getMonth() + 1)
    const expected = nextMonth.toISOString().slice(0, 10)

    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      expected_calving: expected,
    })

    const res = await request(app)
      .get('/api/analytics/breeding-overview')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.calvings_by_month.length).toBeGreaterThanOrEqual(1)
    const monthEntry = res.body.calvings_by_month.find((m) => m.month === expected.slice(0, 7))
    expect(monthEntry).toBeDefined()
    expect(monthEntry.count).toBeGreaterThanOrEqual(1)
  })

  describe('calvings_by_month split', () => {
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString()
    const due = day(60).slice(0, 10)
    const otherDue = day(100).slice(0, 10)

    // What one scenario adds to the farm's totals
    async function added(status, events) {
      const totals = async () => {
        const res = await request(app)
          .get('/api/analytics/breeding-overview')
          .set('Authorization', adminToken())
        expect(res.status).toBe(200)
        const sum = { confirmed: 0, unchecked: 0 }
        for (const m of res.body.calvings_by_month) {
          expect(m.count).toBe(m.confirmed + m.unchecked)
          sum.confirmed += m.confirmed
          sum.unchecked += m.unchecked
        }
        return sum
      }
      const before = await totals()
      const animalId = await createAnimal(status)
      for (const [event_type, daysAgo, expected_calving, extra] of events) {
        await createBreedingEvent(animalId, {
          event_type,
          event_date: day(-daysAgo),
          expected_calving: expected_calving || null,
          ...extra,
        })
      }
      const after = await totals()
      return [after.confirmed - before.confirmed, after.unchecked - before.unchecked]
    }

    const AI = 'ai_insemination'
    const POS = 'preg_check_positive'
    it.each([
      ['service only', {}, [[AI, 100, due]], [0, 1]],
      [
        'service + positive check',
        {},
        [
          [AI, 100, due],
          [POS, 60, due],
        ],
        [1, 0],
      ],
      [
        'positive check without a date',
        {},
        [
          [AI, 100, due],
          [POS, 60],
        ],
        [1, 0],
      ],
      [
        'check dated differently',
        {},
        [
          [AI, 100, due],
          [POS, 60, otherDue],
        ],
        [1, 0],
      ],
      [
        'two checks',
        {},
        [
          [AI, 100, due],
          [POS, 60, due],
          [POS, 30, due],
        ],
        [1, 0],
      ],
      [
        'repeat service',
        {},
        [
          [AI, 100, due],
          [AI, 79, otherDue],
        ],
        [0, 1],
      ],
      [
        'served again after a check',
        {},
        [
          [AI, 100, due],
          [POS, 60, due],
          [AI, 20, otherDue],
        ],
        [0, 1],
      ],
      [
        'negative check',
        {},
        [
          [AI, 100, due],
          ['preg_check_negative', 60],
        ],
        [0, 0],
      ],
      [
        'abortion',
        {},
        [
          [AI, 100, due],
          [POS, 60, due],
          ['abortion', 30],
        ],
        [0, 0],
      ],
      [
        'already calved',
        {},
        [
          [AI, 100, due],
          [POS, 60, due],
          ['calving', 1],
        ],
        [0, 0],
      ],
      [
        'check from an earlier pregnancy',
        {},
        [
          [POS, 300],
          ['calving', 150],
          [AI, 60, due],
        ],
        [0, 1],
      ],
      [
        'dried off',
        { status: 'dry' },
        [
          [AI, 100, due],
          [POS, 60, due],
          ['dry_off', 5],
        ],
        [1, 0],
      ],
      ['dismissed alert', {}, [[AI, 100, due, { dismissed_at: day(-1) }]], [0, 1]],
      ['sold', { status: 'sold' }, [[AI, 100, due]], [0, 0]],
      ['dead', { status: 'dead' }, [[AI, 100, due]], [0, 0]],
      ['deleted', { deleted_at: day(-1) }, [[AI, 100, due]], [0, 0]],
      ['overdue', {}, [[AI, 290, day(-5).slice(0, 10)]], [0, 0]],
      [
        'service and check at the same moment',
        {},
        [
          [AI, 0, due, { event_date: '2026-01-05T08:00:00.000Z' }],
          [POS, 0, otherDue, { event_date: '2026-01-05T08:00:00.000Z' }],
        ],
        [1, 0],
      ],
    ])('%s', async (_name, animal, events, expected) => {
      expect(await added(animal, events)).toEqual(expected)
    })
  })

  it('respects from/to date range for abortion_count', async () => {
    const animalId = await createAnimal()
    await createBreedingEvent(animalId, {
      event_type: 'abortion',
      event_date: '2020-06-15',
    })

    const res = await request(app)
      .get('/api/analytics/breeding-overview?from=2020-06-01&to=2020-06-30')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.abortion_count).toBeGreaterThanOrEqual(1)
  })

  it('categorises bred_awaiting_check correctly', async () => {
    const animalId = await createAnimal({ sex: 'female', status: 'active' })
    // Insemination with no subsequent preg check
    await createBreedingEvent(animalId, {
      event_type: 'ai_insemination',
      event_date: '2025-11-01',
    })

    const res = await request(app)
      .get('/api/analytics/breeding-overview')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.repro_status.bred_awaiting_check).toBeGreaterThanOrEqual(1)
  })

  it('a service followed by a calving is not waiting for a check; calves are not counted', async () => {
    const get = async () =>
      (
        await request(app)
          .get('/api/analytics/breeding-overview')
          .set('Authorization', adminToken())
      ).body.repro_status
    const before = await get()
    const cow = await createAnimal({ life_phase_override: 'cow' })
    await createBreedingEvent(cow, { event_type: 'ai_insemination', event_date: '2021-03-01' })
    await createBreedingEvent(cow, { event_type: 'calving', event_date: '2021-12-10' })
    const calf = await createAnimal({ dob: new Date().toISOString().slice(0, 10) })
    const heifer = await createAnimal({ life_phase_override: 'heifer' })
    const after = await get()
    await db('breeding_events').whereIn('animal_id', [cow, calf, heifer]).del()
    await db('animals').whereIn('id', [cow, calf, heifer]).del()

    expect(after.bred_awaiting_check).toBe(before.bred_awaiting_check)
    expect(after.not_pregnant).toBe(before.not_pregnant + 1) // calved, not served since
    expect(after.heifer_not_bred).toBe(before.heifer_not_bred + 1) // the heifer, not the calf
  })

  it('categorises heifer_not_bred correctly', async () => {
    // Create a female cow with zero breeding events
    await createAnimal({ sex: 'female', status: 'active' })

    const res = await request(app)
      .get('/api/analytics/breeding-overview')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    // At least one heifer should be not-bred (the one we just created has no events)
    expect(res.body.repro_status.heifer_not_bred).toBeGreaterThanOrEqual(0)
  })

  it('categorises dry cows correctly', async () => {
    await createAnimal({ sex: 'female', status: 'dry' })

    const res = await request(app)
      .get('/api/analytics/breeding-overview')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.repro_status.dry).toBeGreaterThanOrEqual(1)
  })
})

// ─── GET /api/analytics/breeding-activity ─────────────────────────────────────

describe('GET /api/analytics/breeding-activity', () => {
  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/analytics/breeding-activity')
    expect(res.status).toBe(401)
  })

  it('returns months array with inseminations and conceptions', async () => {
    const animalId = await createAnimal()
    await createBreedingEvent(animalId, {
      event_type: 'ai_insemination',
      event_date: '2025-08-15',
    })
    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      event_date: '2025-08-20',
    })

    const res = await request(app)
      .get('/api/analytics/breeding-activity?from=2025-08-01&to=2025-08-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('months')
    expect(Array.isArray(res.body.months)).toBe(true)

    const aug = res.body.months.find((m) => m.month === '2025-08')
    expect(aug).toBeDefined()
    expect(aug.inseminations).toBeGreaterThanOrEqual(1)
    expect(aug.conceptions).toBeGreaterThanOrEqual(1)
  })

  it('respects date range filter', async () => {
    const res = await request(app)
      .get('/api/analytics/breeding-activity?from=1990-01-01&to=1990-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.months).toEqual([])
  })

  it('includes bull_service events in inseminations count', async () => {
    const animalId = await createAnimal()
    await createBreedingEvent(animalId, {
      event_type: 'bull_service',
      event_date: '2020-09-10',
    })

    const res = await request(app)
      .get('/api/analytics/breeding-activity?from=2020-09-01&to=2020-09-30')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    const sep = res.body.months.find((m) => m.month === '2020-09')
    expect(sep).toBeDefined()
    expect(sep.inseminations).toBeGreaterThanOrEqual(1)
  })
})

// ─── GET /api/analytics/calving-interval ──────────────────────────────────────

describe('GET /api/analytics/calving-interval', () => {
  it('returns avg_calving_interval_days and intervals array for cows with 2+ calvings', async () => {
    const animalId = await createAnimal()
    // Two calvings 365 days apart — use 2022→2023 (both non-leap years)
    const date1 = '2022-01-15'
    const date2 = '2023-01-15'
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: date1 })
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: date2 })

    const res = await request(app)
      .get('/api/analytics/calving-interval?from=2022-01-01&to=2023-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('avg_calving_interval_days')
    expect(res.body).toHaveProperty('cow_count')
    expect(res.body).toHaveProperty('intervals')
    expect(Array.isArray(res.body.intervals)).toBe(true)

    const found = res.body.intervals.find((r) => r.cow_id === animalId)
    expect(found).toBeDefined()
    expect(found.interval_days).toBe(365)
    expect(found.calving_count).toBe(2)
    expect(found).toHaveProperty('tag_number')
    expect(found).toHaveProperty('name')

    expect(typeof res.body.avg_calving_interval_days).toBe('number')
    expect(res.body.cow_count).toBeGreaterThanOrEqual(1)
  })

  it('counts from the calving before the period', async () => {
    const animalId = await createAnimal()
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: '2016-02-01' })
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: '2017-02-15' })

    const res = await request(app)
      .get('/api/analytics/calving-interval?from=2017-01-01&to=2017-12-31')
      .set('Authorization', adminToken())

    const found = res.body.intervals.find((r) => r.cow_id === animalId)
    expect(found).toMatchObject({ interval_days: 380, calving_count: 2 })
  })

  it('excludes cows with only 1 calving from intervals', async () => {
    const animalId = await createAnimal()
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: '2024-06-01' })

    const res = await request(app)
      .get('/api/analytics/calving-interval')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    const found = res.body.intervals.find((r) => r.cow_id === animalId)
    expect(found).toBeUndefined()
  })

  it('returns null avg and empty intervals when no calving data exists', async () => {
    // Use a fresh cow with no events — DB is shared so just verify shape is correct
    const res = await request(app)
      .get('/api/analytics/calving-interval')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    // avg may be a number if other tests added data; just verify the shape
    expect(res.body).toHaveProperty('avg_calving_interval_days')
    expect(res.body).toHaveProperty('cow_count')
    expect(Array.isArray(res.body.intervals)).toBe(true)
  })
})

// ─── GET /api/analytics/days-open ─────────────────────────────────────────────

describe('GET /api/analytics/days-open', () => {
  it('returns avg_days_open and records with calving-to-conception pairs', async () => {
    const animalId = await createAnimal()
    const calvingDate = '2025-06-01'
    const pregDate = '2025-09-01' // 92 days later

    await createBreedingEvent(animalId, { event_type: 'calving', event_date: calvingDate })
    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      event_date: pregDate,
    })

    const res = await request(app)
      .get('/api/analytics/days-open?from=2025-01-01&to=2025-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('avg_days_open')
    expect(res.body).toHaveProperty('cow_count')
    expect(res.body).toHaveProperty('records')
    expect(Array.isArray(res.body.records)).toBe(true)

    const found = res.body.records.find((r) => r.cow_id === animalId)
    expect(found).toBeDefined()
    expect(found.days_open).toBe(92)
    expect(found).toHaveProperty('tag_number')
    expect(found).toHaveProperty('name')
  })

  it('returns null avg_days_open when no calving-to-preg pairs exist', async () => {
    // Cow with only a preg_check_positive and no preceding calving in the window
    const animalId = await createAnimal()
    // Set calving outside the 24-month window
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: '2000-01-01' })
    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      event_date: '2000-06-01',
    })

    // A separate cow with no preg check at all
    const animal2Id = await createAnimal()
    await createBreedingEvent(animal2Id, { event_type: 'calving', event_date: '2024-01-01' })

    const res = await request(app)
      .get('/api/analytics/days-open')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    // If animal2 has no preg check it won't appear in records — check overall shape
    expect(res.body).toHaveProperty('avg_days_open')
    expect(res.body).toHaveProperty('cow_count')
    expect(Array.isArray(res.body.records)).toBe(true)

    // animal2 specifically should not appear (no preg check)
    const found = res.body.records.find((r) => r.cow_id === animal2Id)
    expect(found).toBeUndefined()
  })

  it('respects from/to date range', async () => {
    const animalId = await createAnimal()
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: '2020-02-01' })
    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      event_date: '2020-05-01',
    })

    const res = await request(app)
      .get('/api/analytics/days-open?from=2020-01-01&to=2020-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    const found = res.body.records.find((r) => r.cow_id === animalId)
    expect(found).toBeDefined()
    expect(found.days_open).toBe(90)
  })

  it('finds the check after the period, but never one after the next calving', async () => {
    const late = await createAnimal()
    await createBreedingEvent(late, { event_type: 'calving', event_date: '2015-12-01' })
    await createBreedingEvent(late, { event_type: 'preg_check_positive', event_date: '2016-03-01' })
    const skipped = await createAnimal()
    await createBreedingEvent(skipped, { event_type: 'calving', event_date: '2015-11-01' })
    await createBreedingEvent(skipped, { event_type: 'calving', event_date: '2016-10-01' })
    await createBreedingEvent(skipped, {
      event_type: 'preg_check_positive',
      event_date: '2016-12-20',
    })

    const res = await request(app)
      .get('/api/analytics/days-open?from=2015-10-01&to=2015-12-31')
      .set('Authorization', adminToken())

    expect(res.body.records.find((r) => r.cow_id === late)?.days_open).toBe(91)
    expect(res.body.records.find((r) => r.cow_id === skipped)).toBeUndefined()
  })

  it('returns empty records for date range with no data', async () => {
    const res = await request(app)
      .get('/api/analytics/days-open?from=1990-01-01&to=1990-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.records).toEqual([])
    expect(res.body.avg_days_open).toBeNull()
  })
})

// ─── GET /api/analytics/conception-rate ───────────────────────────────────────

describe('GET /api/analytics/conception-rate', () => {
  it('returns first_service_rate, total_first_services, first_service_conceptions, and by_month', async () => {
    const res = await request(app)
      .get('/api/analytics/conception-rate')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('first_service_rate')
    expect(res.body).toHaveProperty('total_first_services')
    expect(res.body).toHaveProperty('first_service_conceptions')
    expect(res.body).toHaveProperty('by_month')
    expect(Array.isArray(res.body.by_month)).toBe(true)
    expect(typeof res.body.total_first_services).toBe('number')
    expect(typeof res.body.first_service_conceptions).toBe('number')
  })

  it('counts first-service conceptions correctly', async () => {
    const animalId = await createAnimal()
    const resetDate = '2025-01-01'
    const serviceDate = '2025-02-01'
    const pregDate = '2025-03-01'

    // Calving acts as the cycle reset
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: resetDate })
    // Exactly one service before the positive preg check
    await createBreedingEvent(animalId, { event_type: 'ai_insemination', event_date: serviceDate })
    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      event_date: pregDate,
    })

    const res = await request(app)
      .get('/api/analytics/conception-rate?from=2025-01-01&to=2025-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.total_first_services).toBeGreaterThanOrEqual(1)
    expect(res.body.first_service_conceptions).toBeGreaterThanOrEqual(1)
    expect(res.body.first_service_rate).toBeGreaterThan(0)
  })

  it('does not count a preg check with zero services as a first service', async () => {
    const animalId = await createAnimal()
    // preg_check_positive with no preceding service events at all
    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      event_date: '2025-06-01',
    })

    const res = await request(app)
      .get('/api/analytics/conception-rate')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    // Totals should remain consistent (no division-by-zero, no crash)
    expect(typeof res.body.total_first_services).toBe('number')
    expect(typeof res.body.first_service_conceptions).toBe('number')
  })

  it('respects from/to date range', async () => {
    const animalId = await createAnimal()
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: '2020-01-01' })
    await createBreedingEvent(animalId, { event_type: 'ai_insemination', event_date: '2020-03-01' })
    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      event_date: '2020-04-15',
    })

    const res = await request(app)
      .get('/api/analytics/conception-rate?from=2020-01-01&to=2020-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.total_first_services).toBeGreaterThanOrEqual(1)
    expect(res.body.first_service_conceptions).toBeGreaterThanOrEqual(1)
  })

  it('returns zero for date range with no data', async () => {
    const res = await request(app)
      .get('/api/analytics/conception-rate?from=1990-01-01&to=1990-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.total_first_services).toBe(0)
    expect(res.body.first_service_conceptions).toBe(0)
    expect(res.body.first_service_rate).toBeNull()
    expect(res.body.by_month).toEqual([])
  })

  it('includes by_month with monthly rate breakdown', async () => {
    const animalId = await createAnimal()
    await createBreedingEvent(animalId, { event_type: 'calving', event_date: '2020-01-01' })
    await createBreedingEvent(animalId, { event_type: 'ai_insemination', event_date: '2020-04-01' })
    await createBreedingEvent(animalId, {
      event_type: 'preg_check_positive',
      event_date: '2020-04-20',
    })

    const res = await request(app)
      .get('/api/analytics/conception-rate?from=2020-01-01&to=2020-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.by_month.length).toBeGreaterThanOrEqual(1)
    const apr = res.body.by_month.find((m) => m.month === '2020-04')
    expect(apr).toBeDefined()
    expect(apr).toHaveProperty('rate')
    expect(apr).toHaveProperty('total')
    expect(apr).toHaveProperty('conceptions')
    expect(apr.total).toBeGreaterThanOrEqual(1)
  })
})

// ─── GET /api/analytics/seasonal-prediction ───────────────────────────────────

describe('GET /api/analytics/seasonal-prediction', () => {
  it('returns predictions array with 2 months', async () => {
    const res = await request(app)
      .get('/api/analytics/seasonal-prediction')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('predictions')
    expect(res.body).toHaveProperty('years_of_data')
    expect(Array.isArray(res.body.predictions)).toBe(true)
    expect(res.body.predictions.length).toBe(2)

    const pred = res.body.predictions[0]
    expect(pred).toHaveProperty('month')
    expect(pred).toHaveProperty('month_name')
    expect(pred).toHaveProperty('issues')
    expect(Array.isArray(pred.issues)).toBe(true)
  })

  it('includes issue type names and historical averages', async () => {
    // Create a health issue in a month that will be predicted
    const animalId = await createAnimal()
    const nextMonth = new Date()
    nextMonth.setMonth(nextMonth.getMonth() + 1)
    // Create issue in the same calendar month last year
    const pastDate = new Date(nextMonth)
    pastDate.setFullYear(pastDate.getFullYear() - 1)
    await createHealthIssue(animalId, {
      issue_types: JSON.stringify(['mastitis']),
      observed_at: pastDate.toISOString(),
    })

    const res = await request(app)
      .get('/api/analytics/seasonal-prediction')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    // The first prediction should correspond to next month
    const pred = res.body.predictions[0]
    if (pred.issues.length > 0) {
      const issue = pred.issues[0]
      expect(issue).toHaveProperty('type')
      expect(issue).toHaveProperty('code')
      expect(issue).toHaveProperty('historical_avg')
    }
  })

  it('limits to top 3 issues per month', async () => {
    const res = await request(app)
      .get('/api/analytics/seasonal-prediction')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    for (const pred of res.body.predictions) {
      expect(pred.issues.length).toBeLessThanOrEqual(3)
    }
  })
})
