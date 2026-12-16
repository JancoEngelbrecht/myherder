// Phase 20E Slice 7: /api/breeding-events/upcoming — an alert clears once a later
// event replaces it (backfilled history must not leave stale alerts behind)
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, ADMIN_ID, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')
const { farmClock, addDays } = require('../helpers/farmTime')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

const DAY = 86400_000
/** YYYY-MM-DD n days from today (farm date, like the route) */
const dateIn = (n: number) => addDays(farmClock().date, n)
/** Event instant n days from now */
const at = (n: number) => new Date(Date.now() + n * DAY).toISOString()

async function createAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `UP-${id.slice(0, 6)}`,
    sex: 'female',
    status: 'active',
    ...overrides,
  })
  return id
}

async function addEvent(animalId, eventType, eventDate, expected = {}) {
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
    ...expected,
  })
  return id
}

async function upcoming() {
  const res = await request(app)
    .get('/api/breeding-events/upcoming')
    .set('Authorization', adminToken())
  expect(res.status).toBe(200)
  return res.body
}

/** Every alert for one animal, as `category:event id` (overdue = needsAttention). */
function alertsFor(body, animalId) {
  const out: string[] = []
  for (const key of ['heats', 'calvings', 'pregChecks', 'dryOffs']) {
    for (const row of body[key]) if (row.animal_id === animalId) out.push(`${key}:${row.id}`)
  }
  for (const row of body.needsAttention) {
    if (row.animal_id === animalId) out.push(`overdue-${row.alert_type}:${row.id}`)
  }
  return out.sort()
}

describe('GET /api/breeding-events/upcoming — alerts clear when replaced', () => {
  it('a lone insemination raises its alerts as before', async () => {
    const animalId = await createAnimal()
    const insem = await addEvent(animalId, 'ai_insemination', at(-25), {
      expected_next_heat: dateIn(-4),
      expected_preg_check: dateIn(3),
      expected_calving: dateIn(258),
    })
    expect(alertsFor(await upcoming(), animalId)).toEqual([
      `overdue-heat:${insem}`,
      `pregChecks:${insem}`,
    ])
  })

  it('insemination + later positive check: no heat/check alert, calving from the check', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    await addEvent(animalId, 'ai_insemination', at(-25), {
      expected_next_heat: dateIn(-4),
      expected_preg_check: dateIn(3),
      expected_calving: dateIn(5),
      expected_dry_off: dateIn(2),
    })
    const check = await addEvent(animalId, 'preg_check_positive', at(-1), {
      expected_calving: dateIn(10),
      expected_dry_off: dateIn(-3),
    })
    expect(alertsFor(await upcoming(), animalId)).toEqual([
      `calvings:${check}`,
      `overdue-dry_off:${check}`,
    ])
  })

  it('insemination + later calving: no calving alert', async () => {
    const animalId = await createAnimal()
    await addEvent(animalId, 'ai_insemination', at(-286), {
      expected_calving: dateIn(-3),
    })
    await addEvent(animalId, 'calving', at(-2))
    expect(alertsFor(await upcoming(), animalId)).toEqual([])
  })

  it('backfilled old insemination followed by its calving: nothing overdue', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    await addEvent(animalId, 'ai_insemination', at(-300), {
      expected_next_heat: dateIn(-279),
      expected_preg_check: dateIn(-265),
      expected_calving: dateIn(-17),
      expected_dry_off: dateIn(-20),
    })
    await addEvent(animalId, 'calving', at(-10))
    expect((await upcoming()).needsAttention.filter((r) => r.animal_id === animalId)).toEqual([])
  })

  it('a later heat clears a preg-check alert but not a calving alert', async () => {
    const animalId = await createAnimal()
    const insem = await addEvent(animalId, 'ai_insemination', at(-30), {
      expected_preg_check: dateIn(-2),
      expected_calving: dateIn(8),
    })
    const heat = await addEvent(animalId, 'heat_observed', at(-1), {
      expected_next_heat: dateIn(20),
    })
    expect(alertsFor(await upcoming(), animalId)).toEqual([`calvings:${insem}`])
    expect(heat).toBeTruthy()
  })

  it('a later dry-off clears the dry-off alert only', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    const check = await addEvent(animalId, 'preg_check_positive', at(-200), {
      expected_calving: dateIn(10),
      expected_dry_off: dateIn(-5),
    })
    await addEvent(animalId, 'dry_off', at(-4))
    expect(alertsFor(await upcoming(), animalId)).toEqual([`calvings:${check}`])
  })

  it('an event at the same moment does not clear (strictly later only)', async () => {
    const animalId = await createAnimal()
    const when = at(-25)
    const insem = await addEvent(animalId, 'ai_insemination', when, {
      expected_next_heat: dateIn(-4),
    })
    await addEvent(animalId, 'heat_observed', when)
    expect(alertsFor(await upcoming(), animalId)).toEqual([`overdue-heat:${insem}`])
  })

  it('a later event of another animal clears nothing', async () => {
    const animalId = await createAnimal()
    const other = await createAnimal()
    const insem = await addEvent(animalId, 'ai_insemination', at(-25), {
      expected_next_heat: dateIn(-4),
    })
    await addEvent(other, 'calving', at(-1))
    expect(alertsFor(await upcoming(), animalId)).toEqual([`overdue-heat:${insem}`])
  })

  it('a later positive check without its own date does not wipe the calving alert', async () => {
    // Backfilled newest-first: the check went in before the service, so it got no date
    const animalId = await createAnimal({ status: 'pregnant' })
    const insem = await addEvent(animalId, 'ai_insemination', at(-270), {
      expected_calving: dateIn(10),
      expected_dry_off: dateIn(-3),
    })
    await addEvent(animalId, 'preg_check_positive', at(-200))
    expect(alertsFor(await upcoming(), animalId)).toEqual([
      `calvings:${insem}`,
      `overdue-dry_off:${insem}`,
    ])
  })
})

describe('GET /api/breeding-events/upcoming — the farm’s saved windows', () => {
  const { saveSettings, defaultSettings } = require('../services/breedingAlertSettings')
  afterEach(() => db('breeding_alert_settings').del())

  it('uses the days_ahead the admin saved, like the phone alerts', async () => {
    const animalId = await createAnimal()
    const insem = await addEvent(animalId, 'ai_insemination', at(-25), {
      expected_next_heat: dateIn(5),
    })
    // Default window (7 days): the heat 5 days ahead is listed
    expect(alertsFor(await upcoming(), animalId)).toEqual([`heats:${insem}`])

    const settings = defaultSettings()
    settings.types.heat.days_ahead = 3
    await saveSettings(db, DEFAULT_FARM_ID, settings)
    expect(alertsFor(await upcoming(), animalId)).toEqual([])

    settings.types.heat.days_ahead = 5
    await saveSettings(db, DEFAULT_FARM_ID, settings)
    expect(alertsFor(await upcoming(), animalId)).toEqual([`heats:${insem}`])
  })
})
