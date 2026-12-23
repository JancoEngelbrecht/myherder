// Phase 25 C: changing a breed's heat cycle, preg check, gestation or dry-off days
// moves the dates of every open cycle of that breed's animals; closed cycles, dates
// typed by hand, sold/dead animals, other breeds and other farms stay as they are.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const {
  seedUsers,
  seedFarm,
  seedFarmUser,
  tokenForFarm,
  ADMIN_ID,
  DEFAULT_FARM_ID,
} = require('./helpers/setup')
const { adminToken, workerToken } = require('./helpers/tokens')
const { recalcOpenCycles } = require('../services/writes/breedingEvents')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

const DAY = 86400_000
const at = (n: number) => new Date(Date.now() + n * DAY).toISOString()
/** The date n days after an ISO instant, as calcDates gives it (UTC day). */
const plus = (isoDate: string, n: number) => {
  const d = new Date(isoDate)
  d.setDate(d.getDate() + n)
  return d.toISOString().slice(0, 10)
}

let seq = 0
async function createBreed(overrides = {}, farmId = DEFAULT_FARM_ID) {
  const id = randomUUID()
  seq++
  await db('breed_types').insert({
    id,
    farm_id: farmId,
    code: `rc_breed_${seq}`,
    name: `RC Breed ${seq}`,
    heat_cycle_days: 21,
    gestation_days: 279,
    preg_check_days: 35,
    voluntary_waiting_days: 45,
    dry_off_days: 60,
    calf_max_months: 6,
    heifer_min_months: 15,
    young_bull_min_months: 15,
    is_active: true,
    sort_order: 0,
    ...overrides,
  })
  return id
}

async function createAnimal(breedTypeId, overrides = {}, farmId = DEFAULT_FARM_ID) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: farmId,
    tag_number: `RC-${id.slice(0, 6)}`,
    sex: 'female',
    status: 'active',
    breed_type_id: breedTypeId,
    ...overrides,
  })
  return id
}

/** Log an event through the API, so its dates come from calcDates like in the app. */
async function logEvent(animalId, eventType, eventDate, extra = {}, token = adminToken()) {
  const res = await request(app)
    .post('/api/breeding-events')
    .set('Authorization', token)
    .send({ animal_id: animalId, event_type: eventType, event_date: eventDate, ...extra })
  expect(res.status).toBe(201)
  return res.body
}

const row = (id) => db('breeding_events').where({ id }).first()

function patchBreed(id, body, token = adminToken()) {
  return request(app).put(`/api/breed-types/${id}`).set('Authorization', token).send(body)
}

describe('breed timing change moves open cycles', () => {
  it('preg check 35 → 60 moves the open AI’s preg check by 25 days, nothing else', async () => {
    const breed = await createBreed()
    const cow = await createAnimal(breed)
    const date = at(-10)
    const ai = await logEvent(cow, 'ai_insemination', date)
    expect(ai.expected_preg_check).toBe(plus(date, 35))

    const res = await patchBreed(breed, { preg_check_days: 60 })
    expect(res.status).toBe(200)
    expect(res.body.recalculated_events).toBe(1)
    expect(res.body.recalculated_animals).toBe(1)

    const after = await row(ai.id)
    expect(after.expected_preg_check).toBe(plus(date, 60))
    expect(after.expected_next_heat).toBe(ai.expected_next_heat)
    expect(after.expected_calving).toBe(ai.expected_calving)
    expect(after.expected_dry_off).toBe(ai.expected_dry_off)
    const audits = await db('audit_log').where({ entity_id: ai.id, action: 'update' })
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0].new_values)._breed_settings_change).toBe(breed)
  })

  it('dry-off 60 → 45 moves the dry-off 15 days later on the AI and on its positive check', async () => {
    const breed = await createBreed()
    const cow = await createAnimal(breed)
    const date = at(-50)
    const ai = await logEvent(cow, 'ai_insemination', date)
    const check = await logEvent(cow, 'preg_check_positive', at(-5))
    expect(check.expected_dry_off).toBe(ai.expected_dry_off)

    await patchBreed(breed, { dry_off_days: 45 })
    const calving = ai.expected_calving
    expect((await row(ai.id)).expected_dry_off).toBe(plus(`${calving}T00:00:00Z`, -45))
    expect((await row(check.id)).expected_dry_off).toBe(plus(`${calving}T00:00:00Z`, -45))
    expect((await row(check.id)).expected_calving).toBe(calving)
  })

  it('gestation change moves calving and dry-off together', async () => {
    const breed = await createBreed()
    const cow = await createAnimal(breed)
    const date = at(-50)
    const ai = await logEvent(cow, 'ai_insemination', date)
    await patchBreed(breed, { gestation_days: 283 })
    const after = await row(ai.id)
    expect(after.expected_calving).toBe(plus(date, 283))
    expect(after.expected_dry_off).toBe(plus(`${plus(date, 283)}T00:00:00Z`, -60))
  })

  it('leaves a closed cycle, a sold or dead cow, a hand-typed date and another breed alone', async () => {
    const breed = await createBreed()
    const other = await createBreed()
    const calved = await createAnimal(breed)
    const oldAi = await logEvent(calved, 'ai_insemination', at(-300))
    await logEvent(calved, 'calving', at(-20))
    const sold = await createAnimal(breed, { status: 'sold' })
    const soldAi = await logEvent(sold, 'ai_insemination', at(-10))
    const dead = await createAnimal(breed, { status: 'dead' })
    const deadAi = await logEvent(dead, 'ai_insemination', at(-10))
    const handCow = await createAnimal(breed)
    const handAi = await logEvent(handCow, 'ai_insemination', at(-10))
    await db('breeding_events')
      .where({ id: handAi.id })
      .update({ expected_preg_check: '2030-01-01' })
    const otherCow = await createAnimal(other)
    const otherAi = await logEvent(otherCow, 'ai_insemination', at(-10))

    const res = await patchBreed(breed, { preg_check_days: 60 })
    expect(res.body.recalculated_events).toBe(0)
    expect((await row(oldAi.id)).expected_preg_check).toBe(oldAi.expected_preg_check)
    expect((await row(soldAi.id)).expected_preg_check).toBe(soldAi.expected_preg_check)
    expect((await row(deadAi.id)).expected_preg_check).toBe(deadAi.expected_preg_check)
    expect((await row(handAi.id)).expected_preg_check).toBe('2030-01-01')
    expect((await row(otherAi.id)).expected_preg_check).toBe(otherAi.expected_preg_check)
  })

  it('a cow past her calving date with no calving logged is still recalculated', async () => {
    const breed = await createBreed()
    const cow = await createAnimal(breed, { status: 'pregnant' })
    const date = at(-290)
    const ai = await logEvent(cow, 'ai_insemination', date)
    await patchBreed(breed, { gestation_days: 285 })
    expect((await row(ai.id)).expected_calving).toBe(plus(date, 285))
  })

  it('another farm’s cows of a breed with the same timings are untouched', async () => {
    const farmB = await seedFarm(db, 'rcfarmb')
    const userB = await seedFarmUser(db, farmB, { username: 'rcadmin' })
    const tokenB = tokenForFarm(farmB, userB)
    const breedB = await createBreed({}, farmB)
    const cowB = await createAnimal(breedB, {}, farmB)
    const aiB = await logEvent(cowB, 'ai_insemination', at(-10), {}, tokenB)
    const breedA = await createBreed()
    await patchBreed(breedA, { preg_check_days: 60 })
    expect((await row(aiB.id)).expected_preg_check).toBe(aiB.expected_preg_check)
  })

  it('a moved date lifts the dismissal of that alert only (decision A)', async () => {
    const breed = await createBreed()
    const cow = await createAnimal(breed)
    const ai = await logEvent(cow, 'ai_insemination', at(-10))
    await db('breeding_events')
      .where({ id: ai.id })
      .update({ dismissed_alerts: JSON.stringify(['heat', 'preg_check']) })
    await patchBreed(breed, { preg_check_days: 60 })
    expect(JSON.parse((await row(ai.id)).dismissed_alerts)).toEqual(['heat'])
  })

  it('dryRun reports the change and writes nothing', async () => {
    const breed = await createBreed()
    const cow = await createAnimal(breed)
    const ai = await logEvent(cow, 'ai_insemination', at(-10))
    const result = await db.transaction((trx) =>
      recalcOpenCycles(
        { user: { id: ADMIN_ID, role: 'admin' }, farmId: DEFAULT_FARM_ID, trx, source: 'rest' },
        {
          breedTypeId: breed,
          oldTimings: { preg_check_days: 35, gestation_days: 279 },
          newTimings: { preg_check_days: 60, gestation_days: 279 },
          dryRun: true,
        }
      )
    )
    expect(result.changed).toBe(1)
    expect(result.events[0].changes.expected_preg_check[1]).toBe(plus(ai.event_date, 60))
    expect((await row(ai.id)).expected_preg_check).toBe(ai.expected_preg_check)
  })

  it('a name-only edit runs no recalculation', async () => {
    const breed = await createBreed()
    const res = await patchBreed(breed, { name: 'Renamed RC' })
    expect(res.status).toBe(200)
    expect(res.body.recalculated_events).toBeUndefined()
  })

  it('changed rows come back on an incremental sync pull', async () => {
    const breed = await createBreed()
    const cow = await createAnimal(breed)
    const ai = await logEvent(cow, 'ai_insemination', at(-10))
    await patchBreed(breed, { preg_check_days: 60 })
    // Pull from just before the recalculated row's new updated_at
    const updatedAt = (await row(ai.id)).updated_at
    const pull = await request(app)
      .get('/api/sync/pull')
      .query({ since: new Date(Date.parse(updatedAt) - 1000).toISOString() })
      .set('Authorization', adminToken())
    expect(pull.status).toBe(200)
    const pulled = pull.body.breedingEvents.find((e) => e.id === ai.id)
    expect(pulled?.expected_preg_check).toBe(plus(ai.event_date, 60))
  })

  it('a breed change pushed by sync moves dates too, but the stored row gets no extra fields', async () => {
    const breed = await createBreed()
    const cow = await createAnimal(breed)
    const ai = await logEvent(cow, 'ai_insemination', at(-10))
    const res = await request(app)
      .post('/api/sync/push')
      .set('Authorization', adminToken())
      .send({
        deviceId: randomUUID(),
        changes: [
          {
            entityType: 'breedTypes',
            action: 'update',
            id: breed,
            data: { id: breed, preg_check_days: 60 },
          },
        ],
      })
    expect(res.body.results[0].status).toBe('applied')
    expect(res.body.results[0].serverData.recalculated_events).toBeUndefined()
    expect((await row(ai.id)).expected_preg_check).toBe(plus(ai.event_date, 60))
  })
})

describe('an animal’s breed change moves her open cycle', () => {
  it('Holstein → Ayrshire moves the open AI; her closed cycle stays', async () => {
    const holstein = await createBreed({ gestation_days: 283, preg_check_days: 35 })
    const ayrshire = await createBreed({ gestation_days: 279, preg_check_days: 60 })
    const cow = await createAnimal(holstein)
    const oldAi = await logEvent(cow, 'ai_insemination', at(-400))
    await logEvent(cow, 'calving', at(-100))
    const date = at(-10)
    const ai = await logEvent(cow, 'ai_insemination', date)

    const res = await request(app)
      .put(`/api/animals/${cow}`)
      .set('Authorization', workerToken())
      .send({ breed_type_id: ayrshire })
    expect(res.status).toBe(200)

    const after = await row(ai.id)
    expect(after.expected_preg_check).toBe(plus(date, 60))
    expect(after.expected_calving).toBe(plus(date, 279))
    expect((await row(oldAi.id)).expected_calving).toBe(oldAi.expected_calving)
  })

  it('no breed → a breed: dates computed with the defaults follow the breed', async () => {
    const breed = await createBreed({ gestation_days: 279 })
    const cow = await createAnimal(null)
    const date = at(-10)
    const ai = await logEvent(cow, 'ai_insemination', date)
    expect(ai.expected_calving).toBe(plus(date, 283))
    await request(app)
      .put(`/api/animals/${cow}`)
      .set('Authorization', adminToken())
      .send({ breed_type_id: breed })
    expect((await row(ai.id)).expected_calving).toBe(plus(date, 279))
  })
})

describe('timingsChanged (review fix)', () => {
  const { timingsChanged } = require('../services/writes/breedingEvents')
  it('an empty timing is its default: empty → 0 dry-off days is a change, empty → 60 is not', () => {
    expect(timingsChanged({ dry_off_days: null }, { dry_off_days: 0 })).toBe(true)
    expect(timingsChanged({ dry_off_days: null }, { dry_off_days: 60 })).toBe(false)
    expect(timingsChanged({ preg_check_days: 35 }, { preg_check_days: '35' })).toBe(false)
  })
})
