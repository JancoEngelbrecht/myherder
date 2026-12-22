// Phase 20D Slice 4: per-animal alert mutes (REST, sync, cycle reset, /upcoming)
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const {
  seedUsers,
  seedFarm,
  seedFarmUser,
  tokenForFarm,
  DEFAULT_FARM_ID,
  ADMIN_ID,
} = require('./helpers/setup')
const { adminToken, workerToken, workerTokenWith } = require('./helpers/tokens')
const { muteId } = require('../services/writes/breedingAlertMutes')
const { farmClock, addDays } = require('../helpers/farmTime')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

beforeEach(async () => {
  await db('breeding_alert_mutes').del()
  await db('sync_tombstones').del()
})

async function createAnimal(farmId = DEFAULT_FARM_ID) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: farmId,
    tag_number: `MU-${id.slice(0, 6)}`,
    sex: 'female',
    status: 'active',
  })
  return id
}

const mute = (animalId, type = 'heat', token = adminToken()) =>
  request(app)
    .post('/api/breeding-alerts/mutes')
    .set('Authorization', token)
    .send({ id: muteId(animalId, type), animal_id: animalId, event_type: type })

const unmute = (id, token = adminToken()) =>
  request(app).delete(`/api/breeding-alerts/mutes/${id}`).set('Authorization', token)

const pull = (since, token = adminToken()) =>
  request(app)
    .get('/api/sync/pull')
    .query(since ? { since } : { full: 1 })
    .set('Authorization', token)

const push = (changes, token = adminToken()) =>
  request(app)
    .post('/api/sync/push')
    .set('Authorization', token)
    .send({ deviceId: randomUUID(), changes })

describe('mute ids', () => {
  // Pinned: the phone derives the same id with the uuid package (client test pins it too)
  it('match the value the phone derives', () => {
    expect(muteId('11111111-1111-4111-8111-111111111111', 'heat')).toBe(
      '40fd5f52-5301-5a8b-af67-9a9adff20003'
    )
  })

  it('use the same namespace as the client copy', () => {
    const client = require('fs').readFileSync(
      require('path').join(__dirname, '../../client/src/config/alertMutes.ts'),
      'utf8'
    )
    expect(client).toContain(`MUTE_NS = '${require('../helpers/constants').MUTE_NS}'`)
  })

  it('are derived from the animal and the alert type', () => {
    const a = randomUUID()
    expect(muteId(a, 'heat')).toBe(muteId(a, 'heat'))
    expect(muteId(a, 'heat')).not.toBe(muteId(a, 'calving'))
    expect(muteId(a, 'heat')).not.toBe(muteId(randomUUID(), 'heat'))
  })
})

describe('POST /api/breeding-alerts/mutes', () => {
  it('mutes an animal for one alert type, idempotently', async () => {
    const animal = await createAnimal()
    const first = await mute(animal)
    expect(first.status).toBe(201)
    const second = await mute(animal)
    expect(second.status).toBe(200)
    expect(second.body.id).toBe(first.body.id)
    expect(await db('breeding_alert_mutes').where({ animal_id: animal })).toHaveLength(1)
  })

  it('two phones muting the same cow and type offline end up with one row', async () => {
    const animal = await createAnimal()
    const change = {
      entityType: 'breedingAlertMutes',
      action: 'create',
      id: muteId(animal, 'calving'),
      data: { animal_id: animal, event_type: 'calving' },
    }
    const a = await push([change])
    const b = await push([change], workerToken())
    expect(a.body.results[0].status).toBe('applied')
    expect(b.body.results[0].status).toBe('applied')
    expect(await db('breeding_alert_mutes').where({ animal_id: animal })).toHaveLength(1)
  })

  it('rejects an id that is not the derived one, an unknown type, a missing or other farm’s animal', async () => {
    const animal = await createAnimal()
    const farmB = await seedFarm(db, 'MUTEB', 'Mute B')
    const otherAnimal = await createAnimal(farmB)
    const post = (body) =>
      request(app).post('/api/breeding-alerts/mutes').set('Authorization', adminToken()).send(body)
    expect((await post({ id: randomUUID(), animal_id: animal, event_type: 'heat' })).status).toBe(
      400
    )
    expect(
      (await post({ id: muteId(animal, 'nope'), animal_id: animal, event_type: 'nope' })).status
    ).toBe(400)
    const missing = randomUUID()
    expect(
      (await post({ id: muteId(missing, 'heat'), animal_id: missing, event_type: 'heat' })).status
    ).toBe(404)
    expect((await mute(otherAnimal)).status).toBe(404)
  })

  it('needs can_log_breeding', async () => {
    const animal = await createAnimal()
    expect((await mute(animal, 'heat', await workerTokenWith(['can_record_milk']))).status).toBe(
      403
    )
    expect((await mute(animal, 'heat', workerToken())).status).toBe(201)
  })
})

describe('DELETE /api/breeding-alerts/mutes/:id', () => {
  it('unmutes, leaves a tombstone for the phones, and 404s the second time', async () => {
    const animal = await createAnimal()
    const { body } = await mute(animal)
    expect((await unmute(body.id)).status).toBe(204)
    expect(await db('breeding_alert_mutes')).toHaveLength(0)
    expect(
      await db('sync_tombstones').where({ entity_type: 'breedingAlertMutes', entity_id: body.id })
    ).toHaveLength(1)
    expect((await unmute(body.id)).status).toBe(404)
  })

  it('cannot unmute another farm’s mute', async () => {
    const animal = await createAnimal()
    const { body } = await mute(animal)
    const farmB = await seedFarm(db, 'MUTEC', 'Mute C')
    const adminB = await seedFarmUser(db, farmB, { username: 'mute_c', password: 'x' })
    expect((await unmute(body.id, tokenForFarm(farmB, adminB))).status).toBe(404)
    expect(await db('breeding_alert_mutes')).toHaveLength(1)
  })
})

describe('GET /api/breeding-alerts/mutes', () => {
  it('lists the farm’s mutes, or one animal’s', async () => {
    const a = await createAnimal()
    const b = await createAnimal()
    await mute(a, 'heat')
    await mute(a, 'calving')
    await mute(b, 'heat')
    const all = await request(app)
      .get('/api/breeding-alerts/mutes')
      .set('Authorization', adminToken())
    expect(all.body).toHaveLength(3)
    const one = await request(app)
      .get('/api/breeding-alerts/mutes')
      .query({ animal_id: a })
      .set('Authorization', adminToken())
    expect(one.body.map((m) => m.event_type).sort()).toEqual(['calving', 'heat'])
  })
})

describe('sync', () => {
  it('pull sends mutes to breeding users and leaves them out for others', async () => {
    const animal = await createAnimal()
    await mute(animal)
    const withPermission = await pull(null, workerToken())
    expect(withPermission.body.breedingAlertMutes).toHaveLength(1)
    const without = await pull(null, await workerTokenWith(['can_record_milk']))
    expect(without.body.breedingAlertMutes).toBeUndefined()
  })

  it('an incremental pull carries a new mute and the tombstone of an unmute', async () => {
    const animal = await createAnimal()
    const before = new Date(Date.now() - 5 * 60_000).toISOString()
    const { body } = await mute(animal)
    expect((await pull(before)).body.breedingAlertMutes.map((m) => m.id)).toEqual([body.id])
    await unmute(body.id)
    const after = await pull(before)
    expect(after.body.deleted).toContainEqual({ entityType: 'breedingAlertMutes', id: body.id })
  })

  it('mute, unmute, mute again: the phones keep the mute (no tombstone for a live id)', async () => {
    const animal = await createAnimal()
    const before = new Date(Date.now() - 5 * 60_000).toISOString()
    const { body } = await mute(animal)
    await unmute(body.id)
    await mute(animal)
    const res = await pull(before)
    expect(res.body.breedingAlertMutes.map((m) => m.id)).toEqual([body.id])
    expect(res.body.deleted.filter((d) => d.id === body.id)).toEqual([])
  })

  it('an unmute queued offline is applied, and one of a mute already gone is not an error', async () => {
    const animal = await createAnimal()
    const { body } = await mute(animal)
    const del = {
      entityType: 'breedingAlertMutes',
      action: 'delete',
      id: body.id,
      data: { id: body.id },
    }
    expect((await push([del])).body.results[0].status).toBe('applied')
    expect((await push([del])).body.results[0].status).toBe('applied')
    expect(await db('breeding_alert_mutes')).toHaveLength(0)
  })

  it('a mute queued before another phone unmuted simply mutes again (last write wins)', async () => {
    const animal = await createAnimal()
    const { body } = await mute(animal)
    await unmute(body.id)
    const create = {
      entityType: 'breedingAlertMutes',
      action: 'create',
      id: body.id,
      data: { animal_id: animal, event_type: 'heat' },
    }
    expect((await push([create])).body.results[0].status).toBe('applied')
    expect(await db('breeding_alert_mutes')).toHaveLength(1)
  })
})

describe('new cycle ends the mutes', () => {
  const postEvent = (animal, type, token = adminToken()) =>
    request(app)
      .post('/api/breeding-events')
      .set('Authorization', token)
      .send({ animal_id: animal, event_type: type, event_date: new Date().toISOString() })

  it.each(['calving', 'preg_check_negative', 'abortion'])(
    '%s clears the animal’s mutes and sends tombstones',
    async (eventType) => {
      const animal = await createAnimal()
      const other = await createAnimal()
      const before = new Date(Date.now() - 5 * 60_000).toISOString()
      const heat = (await mute(animal, 'heat')).body
      const calving = (await mute(animal, 'calving')).body
      await mute(other, 'heat')
      expect((await postEvent(animal, eventType)).status).toBe(201)

      expect(await db('breeding_alert_mutes').where({ animal_id: animal })).toHaveLength(0)
      expect(await db('breeding_alert_mutes').where({ animal_id: other })).toHaveLength(1)
      const res = await pull(before)
      expect(res.body.deleted).toEqual(
        expect.arrayContaining([
          { entityType: 'breedingAlertMutes', id: heat.id },
          { entityType: 'breedingAlertMutes', id: calving.id },
        ])
      )
    }
  )

  it('also when the calving arrives through sync push (an offline phone)', async () => {
    const animal = await createAnimal()
    await mute(animal, 'heat')
    const change = {
      entityType: 'breedingEvents',
      action: 'create',
      id: randomUUID(),
      data: { animal_id: animal, event_type: 'calving', event_date: new Date().toISOString() },
    }
    expect((await push([change])).body.results[0].status).toBe('applied')
    expect(await db('breeding_alert_mutes').where({ animal_id: animal })).toHaveLength(0)
  })

  it('an insemination does not end the mutes', async () => {
    const animal = await createAnimal()
    await mute(animal, 'heat')
    await postEvent(animal, 'ai_insemination')
    expect(await db('breeding_alert_mutes').where({ animal_id: animal })).toHaveLength(1)
  })
})

describe('GET /api/breeding-events/upcoming', () => {
  it('lists a muted animal with muted: true, and an unmuted one with muted: false', async () => {
    const quiet = await createAnimal()
    const loud = await createAnimal()
    const today = farmClock().date
    const now = new Date().toISOString()
    for (const animal of [quiet, loud]) {
      await db('breeding_events').insert({
        id: randomUUID(),
        farm_id: DEFAULT_FARM_ID,
        animal_id: animal,
        event_type: 'ai_insemination',
        event_date: now,
        expected_next_heat: addDays(today, 1),
        recorded_by: ADMIN_ID,
        created_at: now,
        updated_at: now,
      })
    }
    await mute(quiet, 'heat')
    const res = await request(app)
      .get('/api/breeding-events/upcoming')
      .set('Authorization', adminToken())
    const byAnimal = Object.fromEntries(res.body.heats.map((h) => [h.animal_id, h.muted]))
    expect(byAnimal[quiet]).toBe(true)
    expect(byAnimal[loud]).toBe(false)
  })
})
