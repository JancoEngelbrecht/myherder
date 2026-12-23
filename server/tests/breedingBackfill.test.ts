// Phase 20E: breeding events entered after the fact (backfilled history).
// Each rule is checked through REST and through /api/sync/push (offline phones).
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, ADMIN_ID, DEFAULT_FARM_ID } = require('./helpers/setup')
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

const animalRow = (id) => db('animals').where({ id }).first()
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

// ─── Slice 4: status follows the newest event; sold/dead untouched ─────────────

/** An event already on record (inserted directly, as if synced earlier). */
async function seedEvent(animalId, eventType, eventDate) {
  const id = randomUUID()
  const now = new Date().toISOString()
  await db('breeding_events').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    event_type: eventType,
    event_date: eventDate,
    recorded_by: ADMIN_ID,
    created_at: now,
    updated_at: now,
  })
  return id
}

describe.each(['rest', 'push'])('status from backfilled events (%s)', (via) => {
  it('a backdated calving leaves a pregnant cow pregnant, but makes her a cow', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    await seedEvent(animalId, 'preg_check_positive', '2026-10-01T08:00:00.000Z')
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'calving',
      event_date: '2026-01-15T08:00:00.000Z',
    })
    const animal = await animalRow(animalId)
    expect(animal.status).toBe('pregnant')
    expect(animal.life_phase_override).toBe('cow')
  })

  it('a calving on a dead animal leaves her dead', async () => {
    const animalId = await createAnimal({ status: 'dead' })
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'calving',
      event_date: '2026-12-01T08:00:00.000Z',
    })
    const animal = await animalRow(animalId)
    expect(animal.status).toBe('dead')
    expect(animal.life_phase_override).toBe('cow')
  })

  it('a sold animal keeps her status after a positive check', async () => {
    const animalId = await createAnimal({ status: 'sold' })
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'preg_check_positive',
      event_date: '2026-12-01T08:00:00.000Z',
    })
    expect((await animalRow(animalId)).status).toBe('sold')
  })

  it('the newest event still changes the status', async () => {
    const animalId = await createAnimal({ status: 'active' })
    await seedEvent(animalId, 'calving', '2026-01-15T08:00:00.000Z')
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'preg_check_positive',
      event_date: '2026-06-01T08:00:00.000Z',
    })
    expect((await animalRow(animalId)).status).toBe('pregnant')
  })

  it('an event on the same date as the newest one applies', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    await seedEvent(animalId, 'preg_check_positive', '2026-06-01T08:00:00.000Z')
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'abortion',
      event_date: '2026-06-01T08:00:00.000Z',
    })
    expect((await animalRow(animalId)).status).toBe('active')
  })

  it('a later event that changes no status (insemination) does not block', async () => {
    const animalId = await createAnimal({ status: 'active' })
    await seedEvent(animalId, 'ai_insemination', '2026-08-01T08:00:00.000Z')
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'preg_check_positive',
      event_date: '2026-06-01T08:00:00.000Z',
    })
    expect((await animalRow(animalId)).status).toBe('pregnant')
  })

  it('a backdated insemination on a calf on Auto still makes her a heifer', async () => {
    const animalId = await createAnimal({ status: 'active', dob: '2026-01-01' })
    await seedEvent(animalId, 'preg_check_negative', '2026-11-01T08:00:00.000Z')
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2026-10-01T08:00:00.000Z',
    })
    expect((await animalRow(animalId)).life_phase_override).toBe('heifer')
  })

  it('audits the animal change with old and new status and phase', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    const ev = await logEvent(via, {
      animal_id: animalId,
      event_type: 'calving',
      event_date: '2026-12-01T08:00:00.000Z',
    })
    const entry = await db('audit_log')
      .where({ entity_type: 'animal', entity_id: animalId, action: 'update' })
      .first()
    expect(JSON.parse(entry.old_values)).toEqual({
      status: 'pregnant',
      life_phase_override: null,
      last_calving_date: null,
    })
    expect(JSON.parse(entry.new_values)).toMatchObject({
      status: 'active',
      life_phase_override: 'cow',
      last_calving_date: '2026-12-01',
      _breeding_event: { id: ev.id, event_type: 'calving' },
    })
  })

  it('no audit entry when nothing changes', async () => {
    const animalId = await createAnimal({ status: 'dead', life_phase_override: 'cow' })
    const event = {
      animal_id: animalId,
      event_type: 'calving',
      event_date: '2026-12-01T08:00:00.000Z',
    }
    await logEvent(via, event)
    // The first calving sets the last calving date (Phase 29), nothing else: she is dead
    const first = await db('audit_log').where({ entity_type: 'animal', entity_id: animalId })
    expect(first).toHaveLength(1)
    expect(JSON.parse(first[0].new_values)).toMatchObject({
      status: 'dead',
      last_calving_date: '2026-12-01',
    })
    // An older one changes nothing at all
    await logEvent(via, { ...event, event_date: '2026-06-01T08:00:00.000Z' })
    const entries = await db('audit_log').where({ entity_type: 'animal', entity_id: animalId })
    expect(entries).toHaveLength(1)
  })

  it('changing an old event’s type to calving does not overwrite a newer status', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    const old = await seedEvent(animalId, 'heat_observed', '2026-01-15T08:00:00.000Z')
    await seedEvent(animalId, 'preg_check_positive', '2026-10-01T08:00:00.000Z')
    await editEvent(via, old, { event_type: 'calving' })
    const animal = await animalRow(animalId)
    expect(animal.status).toBe('pregnant')
    expect(animal.life_phase_override).toBe('cow')
  })
})

describe('deleting a past-dated event via sync push', () => {
  it('removes it with a tombstone and leaves the status as is', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    const old = await seedEvent(animalId, 'calving', '2026-01-15T08:00:00.000Z')
    const res = await request(app)
      .post('/api/sync/push')
      .set('Authorization', adminToken())
      .send({
        deviceId: randomUUID(),
        changes: [{ entityType: 'breedingEvents', action: 'delete', id: old, data: { id: old } }],
      })
    expect(res.body.results[0].status).toBe('applied')
    expect(await eventRow(old)).toBeUndefined()
    const tomb = await db('sync_tombstones').where({ entity_id: old }).first()
    expect(tomb).toBeTruthy()
    expect((await animalRow(animalId)).status).toBe('pregnant')
  })
})

// ─── Slice 5: preg check prefill from the service before it ────────────────────

describe.each(['rest', 'push'])('positive check takes the service before it (%s)', (via) => {
  it('ignores an insemination dated after the check', async () => {
    const animalId = await createAnimal()
    const before = await logEvent(via, {
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2026-03-01T08:00:00.000Z',
    })
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2026-09-01T08:00:00.000Z',
    })
    const check = await logEvent(via, {
      animal_id: animalId,
      event_type: 'preg_check_positive',
      event_date: '2026-04-10T08:00:00.000Z',
    })
    expect(day(check.expected_calving)).toBe(day(before.expected_calving))
  })

  it('no insemination before the check → no expected calving', async () => {
    const animalId = await createAnimal()
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2026-09-01T08:00:00.000Z',
    })
    const check = await logEvent(via, {
      animal_id: animalId,
      event_type: 'preg_check_positive',
      event_date: '2026-04-10T08:00:00.000Z',
    })
    expect(check.expected_calving).toBeNull()
  })
})

describe.each(['rest', 'push'])('positive check ignores an earlier cycle (%s)', (via) => {
  it('a service before the last calving is not used', async () => {
    const animalId = await createAnimal()
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2025-01-10T08:00:00.000Z',
    })
    await logEvent(via, {
      animal_id: animalId,
      event_type: 'calving',
      event_date: '2025-10-18T08:00:00.000Z',
    })
    const check = await logEvent(via, {
      animal_id: animalId,
      event_type: 'preg_check_positive',
      event_date: '2026-03-01T08:00:00.000Z',
    })
    expect(check.expected_calving).toBeNull()
  })
})
