// Migration 046 widens milk_records.session; existing milkings must come through untouched.
const { randomUUID } = require('crypto')
const db = require('../config/database')
const migration = require('../migrations/046_add_late_morning_session')
const { ADMIN_ID, DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')

const animalId = randomUUID()

const milking = (session) => ({
  id: randomUUID(),
  farm_id: DEFAULT_FARM_ID,
  animal_id: animalId,
  recorded_by: ADMIN_ID,
  session,
  session_time: '04:15',
  litres: 10.5,
  recording_date: '2026-02-15',
  sample_number: 'B7',
})

const rows = () => db('milk_records').orderBy('id')
const indexNames = async () =>
  db.client.config.client === 'better-sqlite3'
    ? (await db.raw('PRAGMA index_list(milk_records)')).map((i) => i.name).sort()
    : [...new Set((await db.raw('SHOW INDEX FROM milk_records'))[0].map((i) => i.Key_name))].sort()

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  await db('animals').insert({
    id: animalId,
    farm_id: DEFAULT_FARM_ID,
    tag_number: 'MIG-46',
    sex: 'female',
    status: 'active',
  })
})

afterAll(() => db.destroy())

it('down and up keep every row, index and the one-per-session rule', async () => {
  await db('milk_records').insert([milking('morning'), milking('afternoon'), milking('evening')])
  const before = await rows()
  const indexes = await indexNames()
  expect(before).toHaveLength(3)

  await migration.down(db)
  expect(await rows()).toEqual(before)

  await migration.up(db)
  expect(await rows()).toEqual(before)
  expect(await indexNames()).toEqual(indexes)
  await expect(db('milk_records').insert(milking('morning'))).rejects.toMatchObject({
    message: expect.stringMatching(/unique|duplicate/i),
  })
})

it('down refuses while late morning milkings exist, and loses nothing', async () => {
  await db('milk_records').insert(milking('late_morning'))
  await expect(migration.down(db)).rejects.toThrow(/late_morning/)
  expect(await db('milk_records').where('session', 'late_morning')).toHaveLength(1)
})
