// Phase 19.5 push/pull edge cases (split from syncPersistence.test.ts: each file
// gets its own app instance, so the 30-pushes-per-minute limiter doesn't trip).
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { DEFAULT_FARM_ID, seedUsers, seedFarm } = require('./helpers/setup')
const { adminToken, workerToken } = require('./helpers/tokens')

const deviceId = randomUUID()
let cowId // female, healthy
let otherFarmAnimalId

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()

async function insertAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `SP-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    created_at: iso(),
    updated_at: iso(),
    ...overrides,
  })
  return id
}

function push(changes, token = workerToken()) {
  return request(app).post('/api/sync/push').set('Authorization', token).send({ deviceId, changes })
}

function change(entityType, action, data, extra = {}) {
  const id = data?.id || randomUUID()
  return { entityType, action, id, data: { ...data, id }, updatedAt: iso(), ...extra }
}

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  cowId = await insertAnimal()
  const otherFarm = await seedFarm(db, 'SPOTHER')
  otherFarmAnimalId = randomUUID()
  await db('animals').insert({
    id: otherFarmAnimalId,
    farm_id: otherFarm,
    tag_number: 'OTHER-1',
    sex: 'female',
    status: 'active',
    created_at: iso(),
    updated_at: iso(),
  })
})

afterAll(() => db.destroy())

describe('sync: push/pull edge cases', () => {
  it('rejects only a malformed change, not the whole batch', async () => {
    const good = change('milkRecords', 'create', {
      animal_id: cowId,
      session: 'evening',
      recording_date: '2026-09-02',
      litres: 4,
    })
    const res = await push([
      good,
      { entityType: 'nonsense', action: 'create', id: 'not-a-uuid', data: {} },
    ])
    expect(res.status).toBe(200)
    expect(res.body.results[0].status).toBe('applied')
    expect(res.body.results[1]).toMatchObject({
      status: 'error',
      code: 'INVALID_CHANGE',
      retryable: false,
    })
  })

  it('answers a re-sent create (request timed out after saving) with the saved row', async () => {
    const c = change('milkRecords', 'create', {
      animal_id: cowId,
      session: 'morning',
      recording_date: '2026-09-03',
      litres: 7,
    })
    await push([c])
    const res = await push([c])
    expect(res.body.results[0]).toMatchObject({ status: 'applied' })
    expect(res.body.results[0].serverData.id).toBe(c.id)
    expect(Number(res.body.results[0].serverData.litres)).toBe(7)
    expect(await db('milk_records').where({ id: c.id })).toHaveLength(1)
  })

  it('does not report success for a re-sent create of a record deleted meanwhile', async () => {
    const c = change('animals', 'create', {
      tag_number: `DEL-${randomUUID().slice(0, 6)}`,
      sex: 'female',
    })
    await push([c], adminToken())
    await push([change('animals', 'delete', { id: c.id })], adminToken())
    const res = await push([c], adminToken())
    expect(res.body.results[0]).toMatchObject({ status: 'error', code: 'DELETED' })
  })

  it('cannot update or delete another farm’s record via sync', async () => {
    const before = await db('animals').where({ id: otherFarmAnimalId }).first()
    const res = await push(
      [
        change('animals', 'update', { id: otherFarmAnimalId, name: 'Hijacked' }),
        change('animals', 'delete', { id: otherFarmAnimalId }),
      ],
      adminToken()
    )
    // Delete of a record this farm can't see is treated like "already gone"
    expect(res.body.results[0].status).toBe('error')
    const after = await db('animals').where({ id: otherFarmAnimalId }).first()
    expect(after.name).toBe(before.name)
    expect(after.deleted_at).toBeNull()
  })

  it('sets syncedAt before the data it returns (no row slips between pulls)', async () => {
    const started = Date.now()
    const res = await request(app)
      .get('/api/sync/pull')
      .query({ full: '1' })
      .set('Authorization', adminToken())
    expect(Date.parse(res.body.syncedAt)).toBeLessThan(started)
  })
})

describe('sync: milk withdrawal is judged at capture time', () => {
  const DAY = 86400e3
  let animalId

  beforeAll(async () => {
    animalId = await insertAnimal()
    const medicationId = randomUUID()
    await db('medications').insert({
      id: medicationId,
      farm_id: DEFAULT_FARM_ID,
      name: 'Capture-time Med',
      withdrawal_milk_hours: 96,
      withdrawal_meat_days: 0,
      is_active: true,
      created_at: iso(),
      updated_at: iso(),
    })
    // Treated 5 days ago; milk withdrawal ended 1 day ago
    await db('treatments').insert({
      medication_id: medicationId,
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalId,
      administered_by: (await db('users').where('farm_id', DEFAULT_FARM_ID).first()).id,
      treatment_date: iso(-5 * DAY),
      withdrawal_end_milk: iso(-1 * DAY),
      created_at: iso(),
      updated_at: iso(),
    })
  })

  const milk = (session, capturedAt) =>
    change('milkRecords', 'create', {
      animal_id: animalId,
      session,
      recording_date: '2026-10-01',
      litres: 5,
      captured_at: capturedAt,
    })

  it.each([
    ['captured during withdrawal, synced after it ended → discarded', 'morning', -3, true],
    ['captured after withdrawal ended → kept', 'afternoon', 0, false],
    ['captured before the treatment → kept', 'evening', -6, false],
  ])('%s', async (_label, session, days, discarded) => {
    const c = milk(session, iso(days * DAY))
    const res = await push([c])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('milk_records').where({ id: c.id }).first()
    expect(Boolean(row.milk_discarded)).toBe(discarded)
  })
})
