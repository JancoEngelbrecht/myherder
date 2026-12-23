const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { ADMIN_ID, WORKER_ID, DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')
const { adminToken, workerTokenWith, workerIdFor } = require('./helpers/tokens')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

// ── Factory ───────────────────────────────────────────────────────────────────

async function createAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `M-${id.slice(0, 8)}`,
    name: `Cow ${id.slice(0, 4)}`,
    sex: 'female',
    status: 'active',
    ...overrides,
  })
  return id
}

async function createRecord(animalId, overrides = {}) {
  const id = randomUUID()
  await db('milk_records').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    recorded_by: ADMIN_ID,
    session: 'morning',
    litres: 10.5,
    recording_date: '2026-02-15',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  })
  return id
}

// ── GET /api/milk-records (legacy — plain array) ────────────────────────────

describe('GET /api/milk-records (legacy)', () => {
  let animalId

  beforeAll(async () => {
    animalId = await createAnimal({ tag_number: 'LEG-001', name: 'Legacy' })
    await createRecord(animalId, { recording_date: '2026-01-10', session: 'morning' })
    await createRecord(animalId, { recording_date: '2026-01-10', session: 'afternoon' })
  })

  it('returns plain array when no page/limit params', async () => {
    const res = await request(app)
      .get('/api/milk-records?date=2026-01-10')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
    expect(res.body.length).toBeGreaterThanOrEqual(2)
  })

  it('filters by date', async () => {
    const res = await request(app)
      .get('/api/milk-records?date=2026-01-10')
      .set('Authorization', adminToken())

    for (const r of res.body) {
      expect(r.recording_date).toBe('2026-01-10')
    }
  })

  it('filters by session', async () => {
    const res = await request(app)
      .get('/api/milk-records?date=2026-01-10&session=morning')
      .set('Authorization', adminToken())

    for (const r of res.body) {
      expect(r.session).toBe('morning')
    }
  })

  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/milk-records')
    expect(res.status).toBe(401)
  })
})

// ── GET /api/milk-records (paginated) ───────────────────────────────────────

describe('GET /api/milk-records (paginated)', () => {
  let animalA, animalB

  beforeAll(async () => {
    animalA = await createAnimal({ tag_number: 'PG-001', name: 'Alpha' })
    animalB = await createAnimal({ tag_number: 'PG-002', name: 'Beta' })

    // Create records across multiple dates
    for (let day = 1; day <= 5; day++) {
      const d = `2026-03-${String(day).padStart(2, '0')}`
      await createRecord(animalA, { recording_date: d, session: 'morning', litres: day * 2 })
      await createRecord(animalB, { recording_date: d, session: 'morning', litres: day * 3 })
    }
    // Extra afternoon records for animalA
    await createRecord(animalA, {
      recording_date: '2026-03-01',
      session: 'afternoon',
      litres: 5,
      recorded_by: WORKER_ID,
    })
    await createRecord(animalA, { recording_date: '2026-03-02', session: 'afternoon', litres: 7 })
  })

  it('returns paginated response with data + total', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=3')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('data')
    expect(res.body).toHaveProperty('total')
    expect(Array.isArray(res.body.data)).toBe(true)
    expect(res.body.data.length).toBeLessThanOrEqual(3)
    expect(res.body.total).toBeGreaterThanOrEqual(12) // at least our 12 records
  })

  it('pages one at a time through every record exactly once (ties on date)', async () => {
    const all = await request(app)
      .get('/api/milk-records?page=1&limit=100')
      .set('Authorization', adminToken())
    const seen = []
    for (let page = 1; page <= all.body.total; page++) {
      const res = await request(app)
        .get(`/api/milk-records?page=${page}&limit=1`)
        .set('Authorization', adminToken())
      seen.push(res.body.data[0].id)
    }
    expect(new Set(seen).size).toBe(all.body.total)
    expect(seen).toEqual(all.body.data.map((r) => r.id))
  })

  it('paginates correctly (page 2 has different records than page 1)', async () => {
    const p1 = await request(app)
      .get('/api/milk-records?page=1&limit=5')
      .set('Authorization', adminToken())
    const p2 = await request(app)
      .get('/api/milk-records?page=2&limit=5')
      .set('Authorization', adminToken())

    const p1Ids = p1.body.data.map((r) => r.id)
    const p2Ids = p2.body.data.map((r) => r.id)
    // No overlap between pages
    for (const id of p2Ids) {
      expect(p1Ids).not.toContain(id)
    }
  })

  it('filters by from/to date range', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&from=2026-03-02&to=2026-03-04')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    for (const r of res.body.data) {
      expect(r.recording_date >= '2026-03-02').toBe(true)
      expect(r.recording_date <= '2026-03-04').toBe(true)
    }
    // Should have records from days 2, 3, 4 only
    expect(res.body.total).toBeGreaterThanOrEqual(6)
  })

  it('filters by recorded_by', async () => {
    const res = await request(app)
      .get(`/api/milk-records?page=1&limit=50&recorded_by=${WORKER_ID}`)
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.data.length).toBeGreaterThanOrEqual(1)
    for (const r of res.body.data) {
      expect(r.recorded_by).toBe(WORKER_ID)
    }
  })

  it('sorts by litres desc', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&sort=litres&order=desc')
      .set('Authorization', adminToken())

    const litres = res.body.data.map((r) => Number(r.litres))
    for (let i = 1; i < litres.length; i++) {
      expect(litres[i - 1]).toBeGreaterThanOrEqual(litres[i])
    }
  })

  it('sorts by litres asc', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&sort=litres&order=asc')
      .set('Authorization', adminToken())

    const litres = res.body.data.map((r) => Number(r.litres))
    for (let i = 1; i < litres.length; i++) {
      expect(litres[i - 1]).toBeLessThanOrEqual(litres[i])
    }
  })

  it('sorts by tag_number asc', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&sort=tag_number&order=asc')
      .set('Authorization', adminToken())

    const tags = res.body.data.map((r) => r.tag_number)
    for (let i = 1; i < tags.length; i++) {
      expect(tags[i - 1] <= tags[i]).toBe(true)
    }
  })

  it('returns empty data array with total 0 when no matches', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=10&from=2099-01-01&to=2099-12-31')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.data).toEqual([])
    expect(res.body.total).toBe(0)
  })

  it('defaults to page=1 limit=25 when only limit is given', async () => {
    const res = await request(app)
      .get('/api/milk-records?limit=2')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.data.length).toBeLessThanOrEqual(2)
    expect(res.body.total).toBeGreaterThan(2)
  })

  it('includes joined fields (tag_number, animal_name, recorded_by_name)', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=1')
      .set('Authorization', adminToken())

    const rec = res.body.data[0]
    expect(rec).toHaveProperty('tag_number')
    expect(rec).toHaveProperty('animal_name')
    expect(rec).toHaveProperty('recorded_by_name')
  })

  it('returns 400 for invalid sort field', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&sort=invalid')
      .set('Authorization', adminToken())

    expect(res.status).toBe(400)
  })

  it('returns 400 for invalid order', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&order=sideways')
      .set('Authorization', adminToken())

    expect(res.status).toBe(400)
  })

  it('filters by search on cow tag_number', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&search=PG-001')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.data.length).toBeGreaterThanOrEqual(1)
    for (const r of res.body.data) {
      expect(r.tag_number).toBe('PG-001')
    }
  })

  it('filters by search on cow name', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&search=Alpha')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.data.length).toBeGreaterThanOrEqual(1)
    for (const r of res.body.data) {
      expect(r.animal_name).toBe('Alpha')
    }
  })

  it('filters by search on recorded_by_name', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&search=Admin')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.data.length).toBeGreaterThanOrEqual(1)
  })

  it('filters by search on sample_number', async () => {
    const sampleAnimal = await createAnimal({ tag_number: 'SMPL-001', name: 'Sampled' })
    const id = await createRecord(sampleAnimal, {
      recording_date: '2026-03-03',
      sample_number: 'LAB-7781',
    })
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&search=lab-778')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.data.map((r) => r.id)).toEqual([id])
    expect(res.body.data[0].sample_number).toBe('LAB-7781')
  })

  it('filters by discarded=true', async () => {
    // Create a discarded record
    const discardAnimal = await createAnimal({ tag_number: 'DISC-001', name: 'Discard' })
    await createRecord(discardAnimal, {
      recording_date: '2026-03-10',
      session: 'morning',
      milk_discarded: true,
      discard_reason: 'withdrawal',
    })

    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&discarded=true')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    for (const r of res.body.data) {
      expect(r.milk_discarded).toBeTruthy()
    }
  })

  it('filters by discarded=false excludes discarded records', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1&limit=50&discarded=false')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    for (const r of res.body.data) {
      expect(Number(r.milk_discarded)).toBe(0)
    }
  })
})

// ── GET /api/milk-records/recorders ──────────────────────────────────────────

describe('GET /api/milk-records/recorders', () => {
  it('returns distinct recorders', async () => {
    const res = await request(app)
      .get('/api/milk-records/recorders')
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
    expect(res.body.length).toBeGreaterThanOrEqual(1)
    expect(res.body[0]).toHaveProperty('id')
    expect(res.body[0]).toHaveProperty('full_name')
  })

  it('returns 401 without token', async () => {
    const res = await request(app).get('/api/milk-records/recorders')
    expect(res.status).toBe(401)
  })
})

describe('GET /api/milk-records permission enforcement', () => {
  it('returns 403 for worker without can_record_milk', async () => {
    const token = await workerTokenWith([])
    const res = await request(app).get('/api/milk-records').set('Authorization', token)
    expect(res.status).toBe(403)
  })

  it('returns 403 for GET /recorders without can_record_milk', async () => {
    const token = await workerTokenWith([])
    const res = await request(app).get('/api/milk-records/recorders').set('Authorization', token)
    expect(res.status).toBe(403)
  })

  it('returns 403 for GET /summary without can_record_milk', async () => {
    const token = await workerTokenWith([])
    const res = await request(app)
      .get('/api/milk-records/summary?date=2025-01-01')
      .set('Authorization', token)
    expect(res.status).toBe(403)
  })
})

// ── GET /api/milk-records — unbounded request guard ──────────────────────────

describe('GET /api/milk-records unbounded guard', () => {
  it('returns 400 when no filter or pagination is supplied', async () => {
    const res = await request(app).get('/api/milk-records').set('Authorization', adminToken())
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/date|from|to|animal_id|pagination/)
  })

  it('returns 200 with ?date= filter (legacy mode still works)', async () => {
    const res = await request(app)
      .get('/api/milk-records?date=2026-01-10')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
  })

  it('returns 200 with ?from=&to= filter (legacy mode still works)', async () => {
    const res = await request(app)
      .get('/api/milk-records?from=2026-01-01&to=2026-01-31')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
  })

  it('returns 200 with ?animal_id= filter (cow history still works)', async () => {
    const animalId = await createAnimal({ tag_number: `GUARD-${Date.now()}` })
    const res = await request(app)
      .get(`/api/milk-records?animal_id=${animalId}`)
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
  })

  it('returns 200 with ?page=1 (paginated mode still works)', async () => {
    const res = await request(app)
      .get('/api/milk-records?page=1')
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('data')
    expect(res.body).toHaveProperty('total')
  })
})

// ── sample_number (Phase 20F) ───────────────────────────────────────────────

describe('milk record sample_number', () => {
  function postRecord(animalId, extra = {}) {
    return request(app)
      .post('/api/milk-records')
      .set('Authorization', adminToken())
      .send({
        animal_id: animalId,
        session: 'morning',
        litres: 11,
        recording_date: '2026-03-10',
        ...extra,
      })
  }

  it('stores a trimmed sample number on create', async () => {
    const animalId = await createAnimal()
    const res = await postRecord(animalId, { sample_number: '  A-0042 ' })
    expect(res.status).toBe(201)
    const row = await db('milk_records').where({ id: res.body.id }).first()
    expect(row.sample_number).toBe('A-0042')
  })

  it('stores the sample number in capitals', async () => {
    const animalId = await createAnimal()
    const res = await postRecord(animalId, { sample_number: 'a-12b' })
    expect(res.status).toBe(201)
    const row = await db('milk_records').where({ id: res.body.id }).first()
    expect(row.sample_number).toBe('A-12B')
  })

  it('stores an empty sample number as null', async () => {
    const animalId = await createAnimal()
    const res = await postRecord(animalId, { sample_number: '' })
    expect(res.status).toBe(201)
    const row = await db('milk_records').where({ id: res.body.id }).first()
    expect(row.sample_number).toBeNull()
  })

  it('rejects a sample number over 20 characters', async () => {
    const animalId = await createAnimal()
    const res = await postRecord(animalId, { sample_number: 'x'.repeat(21) })
    expect(res.status).toBe(400)
  })

  it('updates only the sample number, litres unchanged', async () => {
    const animalId = await createAnimal()
    const id = await createRecord(animalId, { litres: 9.5 })
    const res = await request(app)
      .put(`/api/milk-records/${id}`)
      .set('Authorization', adminToken())
      .send({ sample_number: 'lab007' })
    expect(res.status).toBe(200)
    const row = await db('milk_records').where({ id }).first()
    expect(row.sample_number).toBe('LAB007')
    expect(Number(row.litres)).toBe(9.5)
  })

  it('clears the sample number when updated to blank', async () => {
    const animalId = await createAnimal()
    const id = await createRecord(animalId, { sample_number: 'B12' })
    const res = await request(app)
      .put(`/api/milk-records/${id}`)
      .set('Authorization', adminToken())
      .send({ sample_number: '  ' })
    expect(res.status).toBe(200)
    const row = await db('milk_records').where({ id }).first()
    expect(row.sample_number).toBeNull()
  })
})

// ── DELETE /api/milk-records/:id + sample-only edits (Phase 20G) ────────────

describe('DELETE /api/milk-records/:id — owner or admin', () => {
  const del = (id, token) =>
    request(app).delete(`/api/milk-records/${id}`).set('Authorization', token)

  it('lets a worker delete their own record and records a tombstone', async () => {
    const animalId = await createAnimal()
    const token = await workerTokenWith(['can_record_milk'])
    const id = await createRecord(animalId, {
      recorded_by: workerIdFor(['can_record_milk']),
      litres: 0,
    })
    const res = await del(id, token)
    expect(res.status).toBe(200)
    expect(await db('milk_records').where({ id }).first()).toBeUndefined()
    const tomb = await db('sync_tombstones')
      .where({ entity_type: 'milkRecords', entity_id: id })
      .first()
    expect(tomb).toBeTruthy()
  })

  it("refuses a worker deleting someone else's record", async () => {
    const animalId = await createAnimal()
    const id = await createRecord(animalId, { recorded_by: ADMIN_ID })
    const res = await del(id, await workerTokenWith(['can_record_milk']))
    expect(res.status).toBe(403)
    expect(await db('milk_records').where({ id }).first()).toBeTruthy()
  })

  it('refuses a worker without can_record_milk, even on their own record', async () => {
    const animalId = await createAnimal()
    const token = await workerTokenWith([])
    const id = await createRecord(animalId, { recorded_by: workerIdFor([]) })
    const res = await del(id, token)
    expect(res.status).toBe(403)
    expect(await db('milk_records').where({ id }).first()).toBeTruthy()
  })

  it("lets an admin delete anyone's record", async () => {
    const animalId = await createAnimal()
    const id = await createRecord(animalId, { recorded_by: WORKER_ID })
    const res = await del(id, adminToken())
    expect(res.status).toBe(200)
    expect(await db('milk_records').where({ id }).first()).toBeUndefined()
  })

  it('returns 404 for a record that does not exist', async () => {
    const res = await del(randomUUID(), adminToken())
    expect(res.status).toBe(404)
  })
})

describe("PUT /api/milk-records/:id — someone else's record", () => {
  const put = async (id, body) =>
    request(app)
      .put(`/api/milk-records/${id}`)
      .set('Authorization', await workerTokenWith(['can_record_milk']))
      .send(body)

  it('lets any milk recorder set only the sample number', async () => {
    const animalId = await createAnimal()
    const id = await createRecord(animalId, { recorded_by: ADMIN_ID, litres: 12 })
    const res = await put(id, { sample_number: 'x9' })
    expect(res.status).toBe(200)
    const row = await db('milk_records').where({ id }).first()
    expect(row.sample_number).toBe('X9')
    expect(Number(row.litres)).toBe(12)
  })

  it('refuses a litres change', async () => {
    const animalId = await createAnimal()
    const id = await createRecord(animalId, { recorded_by: ADMIN_ID, litres: 12 })
    const res = await put(id, { litres: 3 })
    expect(res.status).toBe(403)
    expect(Number((await db('milk_records').where({ id }).first()).litres)).toBe(12)
  })

  it('refuses litres sent together with a sample number', async () => {
    const animalId = await createAnimal()
    const id = await createRecord(animalId, { recorded_by: ADMIN_ID, litres: 12 })
    const res = await put(id, { litres: 3, sample_number: 'Y1' })
    expect(res.status).toBe(403)
    expect((await db('milk_records').where({ id }).first()).sample_number).toBeNull()
  })

  it('refuses a sample number from a worker without can_record_milk', async () => {
    const animalId = await createAnimal()
    const id = await createRecord(animalId, { recorded_by: ADMIN_ID })
    const res = await request(app)
      .put(`/api/milk-records/${id}`)
      .set('Authorization', await workerTokenWith([]))
      .send({ sample_number: 'Z1' })
    expect(res.status).toBe(403)
  })
})

// ── Late morning session (Phase 30) ──────────────────────────────────────────

describe('late_morning session', () => {
  const recording_date = '2026-02-20'
  const post = (body) =>
    request(app).post('/api/milk-records').set('Authorization', adminToken()).send(body)

  it('keeps the 04:00, 10:00 and 15:00 milkings of one cow apart', async () => {
    const animal_id = await createAnimal()
    const milkings = [
      { session: 'morning', session_time: '04:00', litres: 12 },
      { session: 'late_morning', session_time: '10:00', litres: 8 },
      { session: 'afternoon', session_time: '15:00', litres: 6 },
    ]
    for (const milking of milkings) {
      expect((await post({ animal_id, recording_date, ...milking })).status).toBe(201)
    }
    expect((await post({ animal_id, recording_date, ...milkings[1] })).status).toBe(409)
  })

  it('has its own list and its own total in the day summary', async () => {
    const animal_id = await createAnimal()
    const date = '2026-02-21'
    await createRecord(animal_id, { recording_date: date, session: 'morning', litres: 12 })
    await createRecord(animal_id, { recording_date: date, session: 'late_morning', litres: 8 })
    await createRecord(animal_id, { recording_date: date, session: 'afternoon', litres: 6 })

    const list = await request(app)
      .get(`/api/milk-records?date=${date}&session=late_morning`)
      .set('Authorization', adminToken())
    expect(list.body.map((r) => Number(r.litres))).toEqual([8])

    const { body } = await request(app)
      .get(`/api/milk-records/summary?date=${date}`)
      .set('Authorization', adminToken())
    const none = { discarded: 0, withdrawal: 0, calf: 0, taken_out: 0 }
    expect(body.sessions.late_morning).toEqual({ total: 8, usable: 8, ...none, count: 1 })
    expect(body.sessions.evening).toEqual({ total: 0, usable: 0, ...none, count: 0 })
    expect(body.sessions.day.total).toBe(26)
  })

  it('accepts it from a phone (sync push)', async () => {
    const id = randomUUID()
    const data = {
      id,
      animal_id: await createAnimal(),
      recording_date,
      session: 'late_morning',
      session_time: '10:15',
      litres: 7,
    }
    const res = await request(app)
      .post('/api/sync/push')
      .set('Authorization', adminToken())
      .send({
        deviceId: randomUUID(),
        changes: [{ entityType: 'milkRecords', action: 'create', id, data }],
      })
    expect(res.body.results[0].status).toBe('applied')
    expect(await db('milk_records').where({ id }).first('session')).toEqual({
      session: 'late_morning',
    })
  })
})
