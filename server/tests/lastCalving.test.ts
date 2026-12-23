// Phase 29 (plans/usable-milk.md): animals.last_calving_date is the farm day of the
// latest calving/lambing, kept by the breeding write service, pulled by every user.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')
const { adminToken, workerTokenWith } = require('./helpers/tokens')

const OLD = '2020-01-01T00:00:00.000Z'

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

async function createAnimal() {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `LC-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    life_phase_override: 'cow',
    updated_at: OLD,
  })
  return id
}

const day = (v: unknown) =>
  v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)
const animal = async (id: string) => db('animals').where({ id }).first()
const lastCalving = async (id: string) => day((await animal(id)).last_calving_date)

async function logEvent(animalId: string, event_type: string, event_date: string) {
  const res = await request(app)
    .post('/api/breeding-events')
    .set('Authorization', adminToken())
    .send({ animal_id: animalId, event_type, event_date })
  expect(res.status).toBe(201)
  return res.body
}

const patchEvent = (id: string, body: Record<string, unknown>) =>
  request(app).patch(`/api/breeding-events/${id}`).set('Authorization', adminToken()).send(body)

it("takes the farm's day: 00:30 farm time is that day, not the UTC day before", async () => {
  const id = await createAnimal()
  await logEvent(id, 'calving', '2026-12-15T22:30:00.000Z')
  expect(await lastCalving(id)).toBe('2026-12-16')
})

it('a backfilled older calving changes nothing, not even updated_at', async () => {
  const id = await createAnimal()
  await logEvent(id, 'calving', '2026-12-10T08:00:00.000Z')
  const before = await animal(id)
  await logEvent(id, 'calving', '2025-12-01T08:00:00.000Z')
  const after = await animal(id)
  expect(day(after.last_calving_date)).toBe('2026-12-10')
  expect(new Date(after.updated_at).getTime()).toBe(new Date(before.updated_at).getTime())
})

it('a calving that also makes her a cow is one animal update and one audit row', async () => {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `LC-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
  })
  const event = await logEvent(id, 'calving', '2026-12-12T08:00:00.000Z')
  const rows = await db('audit_log').where({ entity_type: 'animal', entity_id: id })
  expect(rows).toHaveLength(1)
  const values = JSON.parse(rows[0].new_values)
  expect(values).toMatchObject({ life_phase_override: 'cow', last_calving_date: '2026-12-12' })
  expect(values._breeding_event.id).toBe(event.id)
})

it('a date edit, a type edit and a delete recompute it', async () => {
  const id = await createAnimal()
  const first = await logEvent(id, 'calving', '2026-06-01T08:00:00.000Z')
  const second = await logEvent(id, 'calving', '2026-12-01T08:00:00.000Z')
  expect(await lastCalving(id)).toBe('2026-12-01')

  expect((await patchEvent(second.id, { event_date: '2026-12-05T08:00:00.000Z' })).status).toBe(200)
  expect(await lastCalving(id)).toBe('2026-12-05')

  expect((await patchEvent(second.id, { event_type: 'heat_observed' })).status).toBe(200)
  expect(await lastCalving(id)).toBe('2026-06-01')

  expect((await patchEvent(second.id, { event_type: 'calving' })).status).toBe(200)
  expect(await lastCalving(id)).toBe('2026-12-05')

  const del = await request(app)
    .delete(`/api/breeding-events/${second.id}`)
    .set('Authorization', adminToken())
  expect(del.status).toBe(200)
  expect(await lastCalving(id)).toBe('2026-06-01')

  await request(app).delete(`/api/breeding-events/${first.id}`).set('Authorization', adminToken())
  expect(await lastCalving(id)).toBeNull()
})

it('a non-birth event leaves the animal alone', async () => {
  const id = await createAnimal()
  await logEvent(id, 'calving', '2026-12-01T08:00:00.000Z')
  const before = await animal(id)
  const heat = await logEvent(id, 'heat_observed', '2026-12-20T08:00:00.000Z')
  await patchEvent(heat.id, { event_date: '2026-12-21T08:00:00.000Z' })
  const after = await animal(id)
  expect(day(after.last_calving_date)).toBe('2026-12-01')
  expect(new Date(after.updated_at).getTime()).toBe(new Date(before.updated_at).getTime())
})

it('lambing counts too', async () => {
  const id = await createAnimal()
  await logEvent(id, 'lambing', '2026-12-03T08:00:00.000Z')
  expect(await lastCalving(id)).toBe('2026-12-03')
})

it('a worker who may only record milk gets the date in the sync pull', async () => {
  const id = await createAnimal()
  await logEvent(id, 'calving', '2026-12-18T08:00:00.000Z')
  const res = await request(app)
    .get('/api/sync/pull')
    .query({ full: '1' })
    .set('Authorization', await workerTokenWith(['can_record_milk']))
  expect(res.status).toBe(200)
  expect(res.body.breedingEvents ?? []).toEqual([])
  const pulled = res.body.animals.find((a: any) => a.id === id)
  expect(day(pulled.last_calving_date)).toBe('2026-12-18')
})

it('GET /api/animals returns the column', async () => {
  const id = await createAnimal()
  await logEvent(id, 'calving', '2026-12-08T08:00:00.000Z')
  const res = await request(app).get('/api/animals').set('Authorization', adminToken())
  expect(day(res.body.find((a: any) => a.id === id).last_calving_date)).toBe('2026-12-08')
})

it('animal saves cannot set it (REST, and a cached full row through sync)', async () => {
  const id = await createAnimal()
  await logEvent(id, 'calving', '2026-12-08T08:00:00.000Z')
  const put = await request(app)
    .put(`/api/animals/${id}`)
    .set('Authorization', adminToken())
    .send({ name: 'Bessie', last_calving_date: '2027-01-01' })
  expect(put.status).toBe(200)
  expect(await lastCalving(id)).toBe('2026-12-08')

  const cached = await animal(id)
  const push = await request(app)
    .post('/api/sync/push')
    .set('Authorization', adminToken())
    .send({
      deviceId: randomUUID(),
      changes: [
        {
          entityType: 'animals',
          action: 'update',
          id,
          data: { ...cached, name: 'Bess', last_calving_date: '2025-01-01' },
        },
      ],
    })
  expect(push.body.results[0].status).toBe('applied')
  expect(await lastCalving(id)).toBe('2026-12-08')
  expect((await animal(id)).name).toBe('Bess')
})
