// Migration 051 (Phase 29): milk_records.milk_use + animals.last_calving_date, with backfills.
const { randomUUID } = require('crypto')
const db = require('../config/database')
const migration = require('../migrations/051_milk_use_and_last_calving')
const { ADMIN_ID, DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')

const OLD = '2020-01-01T00:00:00.000Z'
const DAY = 86_400_000
const day = (v: unknown) =>
  v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

async function animal(tag: string) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: tag,
    sex: 'female',
    status: 'active',
    updated_at: OLD,
  })
  return id
}

async function birth(animalId: string, eventDate: string, type = 'calving') {
  await db('breeding_events').insert({
    id: randomUUID(),
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    event_type: type,
    event_date: eventDate,
    recorded_by: ADMIN_ID,
    created_at: OLD,
    updated_at: OLD,
  })
}

async function milking(animalId: string, discarded: boolean) {
  const id = randomUUID()
  await db('milk_records').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    recorded_by: ADMIN_ID,
    session: discarded ? 'morning' : 'afternoon',
    litres: 9,
    recording_date: '2026-03-01',
    milk_discarded: discarded,
    discard_reason: discarded ? 'Medication withdrawal until 2026-03-02' : null,
  })
  return id
}

it('backfills both columns, bumps only recent births, and runs again safely', async () => {
  await migration.down(db)
  const cow = await animal('MIG51-A')
  const recent = await animal('MIG51-B')
  const none = await animal('MIG51-C')
  await birth(cow, '2024-05-01T08:00:00.000Z')
  await birth(cow, '2025-02-28T22:30:00.000Z') // 00:30 on 1 March, farm time
  await birth(recent, new Date(Date.now() - 3 * DAY).toISOString(), 'lambing')
  const discarded = await milking(cow, true)
  const kept = await milking(cow, false)

  await migration.up(db)

  const rows = await db('animals').whereIn('id', [cow, recent, none])
  const byId = Object.fromEntries(rows.map((r: any) => [r.id, r]))
  expect(day(byId[cow].last_calving_date)).toBe('2025-03-01')
  expect(new Date(byId[cow].updated_at).toISOString()).toBe(OLD)
  expect(byId[recent].last_calving_date).not.toBeNull()
  expect(new Date(byId[recent].updated_at).getTime()).toBeGreaterThan(Date.now() - DAY)
  expect(byId[none].last_calving_date).toBeNull()

  expect((await db('milk_records').where({ id: discarded }).first()).milk_use).toBe('withdrawal')
  expect((await db('milk_records').where({ id: kept }).first()).milk_use).toBeNull()

  // A second run changes nothing
  const before = await db('animals').whereIn('id', [cow, recent]).orderBy('id')
  await migration.up(db)
  expect(await db('animals').whereIn('id', [cow, recent]).orderBy('id')).toEqual(before)
})
