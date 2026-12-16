// Phase 20D Foundation: the shared "what is due" query — heifers ready to breed
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, ADMIN_ID, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')
const { getDueByType } = require('../services/breedingDueService')
const { farmClock, addDays } = require('../helpers/farmTime')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

const today = () => farmClock().date
/** dob that puts the 15-month breeding age `daysFromNow` days away */
const dobWithBreedingAgeIn = (months: number, daysFromNow: number) =>
  addDays(today(), daysFromNow - Math.round(months * 30.44))

async function createAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `HF-${id.slice(0, 6)}`,
    sex: 'female',
    status: 'active',
    ...overrides,
  })
  return id
}

async function addEvent(animalId, eventType) {
  const now = new Date().toISOString()
  await db('breeding_events').insert({
    id: randomUUID(),
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    event_type: eventType,
    event_date: now,
    recorded_by: ADMIN_ID,
    created_at: now,
    updated_at: now,
  })
}

async function heifersReady() {
  const res = await request(app)
    .get('/api/breeding-events/upcoming')
    .set('Authorization', adminToken())
  expect(res.status).toBe(200)
  return res.body.heifersReady.map((h) => h.animal_id)
}

describe('heifersReady', () => {
  it('lists a heifer at breeding age that has not been served', async () => {
    const id = await createAnimal({ dob: dobWithBreedingAgeIn(15, -10) })
    expect(await heifersReady()).toContain(id)
  })

  it('lists a calf that reaches breeding age within the look-ahead window', async () => {
    const soon = await createAnimal({ dob: dobWithBreedingAgeIn(15, 20) })
    const later = await createAnimal({ dob: dobWithBreedingAgeIn(15, 90) })
    const ready = await heifersReady()
    expect(ready).toContain(soon)
    expect(ready).not.toContain(later)
  })

  it('drops off once a first insemination is logged', async () => {
    const id = await createAnimal({ dob: dobWithBreedingAgeIn(15, -30) })
    expect(await heifersReady()).toContain(id)
    await addEvent(id, 'ai_insemination')
    expect(await heifersReady()).not.toContain(id)
  })

  it('never lists a cow, a male, or a sold animal', async () => {
    const dob = dobWithBreedingAgeIn(15, -200)
    const cow = await createAnimal({ dob, life_phase_override: 'cow' })
    const bull = await createAnimal({ dob, sex: 'male' })
    const sold = await createAnimal({ dob, status: 'sold' })
    const ready = await heifersReady()
    for (const id of [cow, bull, sold]) expect(ready).not.toContain(id)
  })

  it("respects the breed's own breeding age", async () => {
    const breedId = randomUUID()
    await db('breed_types').insert({
      id: breedId,
      farm_id: DEFAULT_FARM_ID,
      code: `early-${breedId.slice(0, 6)}`,
      name: 'Early maturing',
      heifer_min_months: 13,
    })
    // 14 months old: past a 13-month breed's age, a calf for the 15-month default
    const dob = addDays(today(), -Math.round(14 * 30.44))
    const early = await createAnimal({ dob, breed_type_id: breedId })
    const standard = await createAnimal({ dob })
    const ready = await heifersReady()
    expect(ready).toContain(early)
    expect(ready).not.toContain(standard)
  })

  it('getDueByType honours a per-type window and a type filter', async () => {
    const id = await createAnimal({ dob: dobWithBreedingAgeIn(15, 20) })
    const narrow = await getDueByType(db, DEFAULT_FARM_ID, {
      today: today(),
      daysAhead: { heifer_ready: 5 },
      types: ['heifer_ready'],
    })
    expect(narrow.heifersReady.map((h) => h.animal_id)).not.toContain(id)
    expect(narrow.heats).toEqual([])
  })
})
