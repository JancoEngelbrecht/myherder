// Full sync pulls send only recent milk history (plans/sync-blank-reload-fix.md)
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { WORKER_ID, DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')
const { adminToken, workerTokenWith } = require('./helpers/tokens')
const { MILK_PULL_WINDOW_DAYS } = require('../services/writes/milkRecords')

const DAY_MS = 86400 * 1000
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10)

let recentId: string
let oldId: string

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  const animalId = randomUUID()
  const now = new Date().toISOString()
  await db('animals').insert({
    id: animalId,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `WIN-${animalId.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
  recentId = randomUUID()
  oldId = randomUUID()
  const base = {
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    session: 'morning',
    litres: 10,
    recorded_by: WORKER_ID,
    created_at: now,
    updated_at: now,
  }
  await db('milk_records').insert([
    { ...base, id: recentId, recording_date: daysAgo(10) },
    { ...base, id: oldId, recording_date: daysAgo(200) },
  ])
})

afterAll(() => db.destroy())

const milkIds = (body: any) => (body.milkRecords || []).map((r: any) => r.id)

describe('GET /api/sync/pull — milk history window', () => {
  it('full pull sends only milk records inside the window and reports it', async () => {
    const res = await request(app).get('/api/sync/pull?full=1').set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(milkIds(res.body)).toContain(recentId)
    expect(milkIds(res.body)).not.toContain(oldId)
    expect(res.body.windows).toEqual({
      milkRecords: { column: 'recording_date', from: daysAgo(MILK_PULL_WINDOW_DAYS) },
    })
  })

  it('incremental pull is not windowed and reports no windows', async () => {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const res = await request(app)
      .get(`/api/sync/pull?since=${encodeURIComponent(since)}`)
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.body.fullPull).toBe(false)
    // The old record was edited (updated_at = now), so it still arrives
    expect(milkIds(res.body)).toContain(oldId)
    expect(res.body.windows).toEqual({})
  })

  it('a pull forced full by a too-old `since` applies the window', async () => {
    const since = new Date(Date.now() - 120 * DAY_MS).toISOString()
    const res = await request(app)
      .get(`/api/sync/pull?since=${encodeURIComponent(since)}`)
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.body.fullPull).toBe(true)
    expect(milkIds(res.body)).toEqual([recentId])
    expect(res.body.windows.milkRecords.from).toBe(daysAgo(MILK_PULL_WINDOW_DAYS))
  })

  it('worker without milk permission gets no milk records and no windows', async () => {
    const res = await request(app)
      .get('/api/sync/pull?full=1')
      .set('Authorization', workerTokenWith(['can_manage_animals']))
    expect(res.status).toBe(200)
    expect(res.body).not.toHaveProperty('milkRecords')
    expect(res.body.windows).toEqual({})
  })
})
