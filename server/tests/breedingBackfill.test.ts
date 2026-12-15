// Phase 20E: breeding events entered after the fact (backfilled history).
// Each rule is checked through REST and through /api/sync/push (offline phones).
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

// ─── Helpers ───────────────────────────────────────────────────────────────────

async function createAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `BF-${id.slice(0, 6)}`,
    sex: 'female',
    status: 'active',
    ...overrides,
  })
  return id
}

const eventRow = (id) => db('breeding_events').where({ id }).first()

function post(body) {
  return request(app).post('/api/breeding-events').set('Authorization', adminToken()).send(body)
}

function patch(id, body) {
  return request(app)
    .patch(`/api/breeding-events/${id}`)
    .set('Authorization', adminToken())
    .send(body)
}

function push(changes) {
  return request(app)
    .post('/api/sync/push')
    .set('Authorization', adminToken())
    .send({ deviceId: randomUUID(), changes })
}

/** Log through REST or sync push; returns the created row. */
async function logEvent(via, body) {
  if (via === 'rest') {
    const res = await post(body)
    expect(res.status).toBe(201)
    return res.body
  }
  const id = randomUUID()
  const res = await push([
    { entityType: 'breedingEvents', action: 'create', id, data: { id, ...body } },
  ])
  expect(res.status).toBe(200)
  expect(res.body.results[0].status).toBe('applied')
  return eventRow(id)
}

async function editEvent(via, id, body) {
  if (via === 'rest') {
    const res = await patch(id, body)
    expect(res.status).toBe(200)
    return res.body
  }
  const res = await push([{ entityType: 'breedingEvents', action: 'update', id, data: body }])
  expect(res.status).toBe(200)
  expect(res.body.results[0].status).toBe('applied')
  return eventRow(id)
}

const day = (d) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10)

// ─── Slice 3: editing keeps a positive preg check's dates ──────────────────────

describe.each(['rest', 'push'])('editing expected dates (%s)', (via) => {
  it('editing a positive check’s date keeps its expected calving and dry-off', async () => {
    const animalId = await createAnimal()
    const check = await logEvent(via, {
      animal_id: animalId,
      event_type: 'preg_check_positive',
      event_date: '2026-06-01T08:00:00.000Z',
      expected_calving: '2027-01-10',
      expected_dry_off: '2026-11-11',
    })
    const edited = await editEvent(via, check.id, { event_date: '2026-06-02T08:00:00.000Z' })
    expect(day(edited.expected_calving)).toBe('2027-01-10')
    expect(day(edited.expected_dry_off)).toBe('2026-11-11')
  })

  it('an edit that sets a new expected calving saves it', async () => {
    const animalId = await createAnimal()
    const check = await logEvent(via, {
      animal_id: animalId,
      event_type: 'preg_check_positive',
      event_date: '2026-06-01T08:00:00.000Z',
      expected_calving: '2027-01-10',
      expected_dry_off: '2026-11-11',
    })
    const edited = await editEvent(via, check.id, {
      event_date: '2026-06-02T08:00:00.000Z',
      expected_calving: '2027-01-20',
      expected_dry_off: '2026-11-21',
    })
    expect(day(edited.expected_calving)).toBe('2027-01-20')
    expect(day(edited.expected_dry_off)).toBe('2026-11-21')
  })

  it('changing an insemination to a calving clears the expected dates', async () => {
    const animalId = await createAnimal()
    const insem = await logEvent(via, {
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2026-03-01T08:00:00.000Z',
    })
    expect(insem.expected_calving).toBeTruthy()
    const edited = await editEvent(via, insem.id, { event_type: 'calving' })
    expect(edited.expected_calving).toBeNull()
    expect(edited.expected_dry_off).toBeNull()
    expect(edited.expected_next_heat).toBeNull()
  })

  it('changing an insemination’s date recomputes its expected dates', async () => {
    const animalId = await createAnimal()
    const insem = await logEvent(via, {
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2026-03-01T08:00:00.000Z',
    })
    const edited = await editEvent(via, insem.id, { event_date: '2026-03-11T08:00:00.000Z' })
    expect(day(edited.expected_next_heat)).toBe('2026-04-01')
    expect(day(edited.expected_calving)).toBe('2026-12-19')
  })

  it('changing an insemination to a positive check keeps calving, drops heat/check', async () => {
    const animalId = await createAnimal()
    const insem = await logEvent(via, {
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2026-03-01T08:00:00.000Z',
    })
    const edited = await editEvent(via, insem.id, { event_type: 'preg_check_positive' })
    expect(day(edited.expected_calving)).toBe(day(insem.expected_calving))
    expect(edited.expected_next_heat).toBeNull()
    expect(edited.expected_preg_check).toBeNull()
  })
})
