// Phase 20D Foundation: the shared "what is due" query; Phase 34: late heifers
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, ADMIN_ID, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')
const { getDueByType, lateHeiferDates } = require('../services/breedingDueService')
const { saveSettings, defaultSettings } = require('../services/breedingAlertSettings')
const { farmClock } = require('../helpers/farmTime')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

const today = () => farmClock().date
/** dob of a heifer `months` old today (calendar months) */
const dobMonthsAgo = (months: number) => {
  const [y, m, d] = today().split('-').map(Number)
  const total = y * 12 + (m - 1) - months
  const day = Math.min(d, 28)
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

async function setHeifersOn(on: boolean) {
  const settings = defaultSettings()
  settings.types.heifer_ready.enabled = on
  await saveSettings(db, DEFAULT_FARM_ID, settings)
}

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

describe('late heifers (heifersReady)', () => {
  beforeAll(() => setHeifersOn(true))

  it('lists an unserved heifer of 18 months, not one of 17', async () => {
    const late = await createAnimal({ dob: dobMonthsAgo(18) })
    const young = await createAnimal({ dob: dobMonthsAgo(17) })
    const list = await heifersReady()
    expect(list).toContain(late)
    expect(list).not.toContain(young)
  })

  it('carries her age and the day she became late', async () => {
    const dob = dobMonthsAgo(20)
    const id = await createAnimal({ dob })
    const res = await request(app)
      .get('/api/breeding-events/upcoming')
      .set('Authorization', adminToken())
    const item = res.body.heifersReady.find((h) => h.animal_id === id)
    expect(item).toMatchObject({ alert_type: 'heifer_ready', age_months: 20 })
    expect(item.late_since).toBe(lateHeiferDates(dob, today()).late_since)
    expect(item.ready_date).toBeUndefined()
  })

  it('a recorded service does not take her off; pregnant, dry or calved does', async () => {
    const served = await createAnimal({ dob: dobMonthsAgo(19) })
    await addEvent(served, 'bull_service')
    const pregnant = await createAnimal({ dob: dobMonthsAgo(19), status: 'pregnant' })
    const dry = await createAnimal({ dob: dobMonthsAgo(19), status: 'dry' })
    const calved = await createAnimal({ dob: dobMonthsAgo(30), life_phase_override: 'cow' })
    const list = await heifersReady()
    expect(list).toContain(served)
    for (const id of [pregnant, dry, calved]) expect(list).not.toContain(id)
  })

  it('never lists a male or a sold animal', async () => {
    const dob = dobMonthsAgo(24)
    const bull = await createAnimal({ dob, sex: 'male' })
    const sold = await createAnimal({ dob, status: 'sold' })
    const list = await heifersReady()
    for (const id of [bull, sold]) expect(list).not.toContain(id)
  })

  it('the breed age does not matter: 18 months for every breed', async () => {
    const breedId = randomUUID()
    await db('breed_types').insert({
      id: breedId,
      farm_id: DEFAULT_FARM_ID,
      code: `early-${breedId.slice(0, 6)}`,
      name: 'Early maturing',
      heifer_min_months: 13,
    })
    const early = await createAnimal({ dob: dobMonthsAgo(14), breed_type_id: breedId })
    expect(await heifersReady()).not.toContain(early)
  })

  it('switched off: /upcoming lists none', async () => {
    const id = await createAnimal({ dob: dobMonthsAgo(22) })
    await setHeifersOn(false)
    expect(await heifersReady()).toEqual([])
    await setHeifersOn(true)
    expect(await heifersReady()).toContain(id)
  })

  it('getDueByType honours a type filter', async () => {
    const id = await createAnimal({ dob: dobMonthsAgo(19) })
    const due = await getDueByType(db, DEFAULT_FARM_ID, { today: today(), types: ['heifer_ready'] })
    expect(due.heifersReady.map((h) => h.animal_id)).toContain(id)
    expect(due.heats).toEqual([])
  })
})

describe('lateHeiferDates', () => {
  it('adds 18 calendar months, clamping the day to the month end', () => {
    expect(lateHeiferDates('2025-01-15', '2026-07-15')).toEqual({
      late_since: '2026-07-15',
      age_months: 18,
    })
    expect(lateHeiferDates('2024-08-31', '2026-02-27')).toEqual({
      late_since: '2026-02-28',
      age_months: 17,
    })
    expect(lateHeiferDates('2025-01-15', '2026-07-14').age_months).toBe(17)
  })
})
