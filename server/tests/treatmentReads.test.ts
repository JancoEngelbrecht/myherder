// What the phone gets of treatments: every medicine (sync pull), and for milkers only the
// cow and the date her milk withdrawal ends.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const migration = require('../migrations/050_resync_multi_medicine_treatments')
const { ADMIN_ID, DEFAULT_FARM_ID, seedUsers, seedFarm, seedFarmUser } = require('./helpers/setup')
const { adminToken, workerTokenWith } = require('./helpers/tokens')

const HOUR = 3600 * 1000
const at = (ms) => new Date(Date.now() + ms).toISOString()
const OLD = '2026-01-05T08:00:00.000Z'

let otherFarm
let otherUser

async function animal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `TR-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    life_phase_override: 'cow',
    ...overrides,
  })
  return id
}

async function medicine(name, farmId = DEFAULT_FARM_ID) {
  const id = randomUUID()
  await db('medications').insert({ id, farm_id: farmId, name })
  return id
}

/** A treatment with the given medicines, straight into the tables (any age, any farm). */
async function treatment(animalId, medicineIds, overrides = {}) {
  const id = randomUUID()
  await db('treatments').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    administered_by: ADMIN_ID,
    medication_id: medicineIds[0],
    treatment_date: at(-HOUR),
    withdrawal_end_milk: at(48 * HOUR),
    withdrawal_end_meat: null,
    notes: 'SECRET NOTE',
    created_at: OLD,
    updated_at: OLD,
    ...overrides,
  })
  for (const medication_id of medicineIds) {
    await db('treatment_medications').insert({
      id: randomUUID(),
      treatment_id: id,
      medication_id,
      dosage: '10ml',
    })
  }
  return id
}

const get = (url, token = adminToken()) => request(app).get(url).set('Authorization', token)
const milker = () => workerTokenWith(['can_record_milk'])

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  otherFarm = await seedFarm(db, 'OTHER1')
  otherUser = await seedFarmUser(db, otherFarm, { username: 'other', role: 'admin' })
})

beforeEach(async () => {
  await db('treatment_medications').delete()
  await db('treatments').delete()
})

afterAll(() => db.destroy())

describe('sync pull: all medicines of a treatment', () => {
  it('sends the same medicines as GET /treatments, one or several', async () => {
    const cow = await animal()
    const [a, b] = [await medicine('Alpha'), await medicine('Beta')]
    const one = await treatment(cow, [a])
    const two = await treatment(cow, [a, b])

    const pull = (await get('/api/sync/pull?full=1')).body
    const byId = Object.fromEntries(pull.treatments.map((t) => [t.id, t]))
    expect(byId[one].medications).toEqual([
      { medication_id: a, medication_name: 'Alpha', dosage: '10ml' },
    ])
    expect(byId[two].medications.map((m) => m.medication_name).sort()).toEqual(['Alpha', 'Beta'])

    const rest = (await get(`/api/treatments?animal_id=${cow}`)).body
    for (const row of rest) {
      expect(byId[row.id].medications).toEqual(row.medications)
      expect(byId[row.id].medication_name).toBe(row.medication_name)
    }
  })

  it('a treatment without medicine links still arrives, with an empty list', async () => {
    const id = await treatment(await animal(), [await medicine('Gone')])
    await db('treatment_medications').where('treatment_id', id).delete()
    const pull = (await get('/api/sync/pull?full=1')).body
    expect(pull.treatments).toHaveLength(1)
    expect(pull.treatments[0].medications).toEqual([])
  })

  it('works over many treatments (more than one query of ids)', async () => {
    const cow = await animal()
    const [a, b] = [await medicine('Many A'), await medicine('Many B')]
    const rows = Array.from({ length: 1005 }, () => ({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: cow,
      administered_by: ADMIN_ID,
      medication_id: a,
      treatment_date: OLD,
      created_at: OLD,
      updated_at: OLD,
    }))
    await db.batchInsert('treatments', rows, 50)
    await db.batchInsert(
      'treatment_medications',
      rows.flatMap((r) =>
        [a, b].map((m) => ({ id: randomUUID(), treatment_id: r.id, medication_id: m }))
      ),
      50
    )
    const pull = (await get('/api/sync/pull?full=1')).body
    expect(pull.treatments).toHaveLength(1005)
    expect(pull.treatments.every((t) => t.medications.length === 2)).toBe(true)
  })

  it("never sends another farm's treatments, medicines or withdrawals", async () => {
    const cow = await animal({ farm_id: otherFarm })
    await treatment(cow, [await medicine('Foreign', otherFarm)], {
      farm_id: otherFarm,
      administered_by: otherUser,
    })
    const pull = (await get('/api/sync/pull?full=1')).body
    expect(pull.treatments).toEqual([])
    expect(pull.milkWithdrawals).toEqual([])
    expect((await get('/api/milk-records/withdrawals')).body).toEqual([])
  })
})

describe('milk withdrawals for milkers', () => {
  it('a milker gets only the cow and the date, from the route and the pull', async () => {
    const cow = await animal()
    const end = at(48 * HOUR)
    await treatment(cow, [await medicine('Hidden Medicine')], { withdrawal_end_milk: end })

    const res = await get('/api/milk-records/withdrawals', await milker())
    expect(res.status).toBe(200)
    expect(res.body).toEqual([{ animal_id: cow, withdrawal_end_milk: expect.anything() }])
    expect(new Date(res.body[0].withdrawal_end_milk).toISOString().slice(0, 19)).toBe(
      end.slice(0, 19)
    )

    for (const query of ['full=1', `since=${at(-HOUR)}`]) {
      const pull = await get(`/api/sync/pull?${query}`, await milker())
      expect(pull.body.milkWithdrawals).toEqual(res.body)
      expect(pull.body.treatments).toBeUndefined()
      expect(pull.text).not.toContain('SECRET NOTE')
    }
    expect((await get('/api/treatments/withdrawal', await milker())).status).toBe(403)
  })

  it('without can_record_milk: refused, and the pull leaves the list out', async () => {
    const token = await workerTokenWith(['can_log_issues'])
    expect((await get('/api/milk-records/withdrawals', token)).status).toBe(403)
    expect((await get('/api/sync/pull?full=1', token)).body).not.toHaveProperty('milkWithdrawals')
  })

  it('needs a login', async () => {
    expect((await request(app).get('/api/milk-records/withdrawals')).status).toBe(401)
  })

  it('follows the withdrawal list: sold, dead, deleted, heifer, expired and meat-only left out', async () => {
    const med = await medicine('Rules')
    const kept = await animal()
    await treatment(kept, [med], { withdrawal_end_milk: at(5 * HOUR) })
    const longest = await treatment(kept, [med], { withdrawal_end_milk: at(72 * HOUR) })
    await treatment(await animal({ status: 'sold' }), [med])
    await treatment(await animal({ status: 'dead' }), [med])
    await treatment(await animal({ deleted_at: OLD }), [med])
    await treatment(await animal({ life_phase_override: 'heifer' }), [med])
    await treatment(await animal(), [med], { withdrawal_end_milk: at(-HOUR) })
    await treatment(await animal(), [med], {
      withdrawal_end_milk: null,
      withdrawal_end_meat: at(90 * HOUR),
    })

    const { body } = await get('/api/milk-records/withdrawals', await milker())
    expect(body.map((w) => w.animal_id)).toEqual([kept])
    const { withdrawal_end_milk } = await db('treatments').where('id', longest).first()
    expect(new Date(body[0].withdrawal_end_milk)).toEqual(new Date(withdrawal_end_milk))

    const list = (await get('/api/treatments/withdrawal')).body
    expect(list.filter((w) => w.withdrawal_end_milk).map((w) => w.animal_id)).toEqual([kept])
  })
})

describe('migration 050: phones fetch treatments with several medicines again', () => {
  it('gives only those a new updated_at, and changes nothing else', async () => {
    const cow = await animal()
    const [a, b] = [await medicine('M1'), await medicine('M2')]
    const one = await treatment(cow, [a])
    const two = await treatment(cow, [a, b])
    const since = at(-HOUR)
    expect((await get(`/api/sync/pull?since=${since}`)).body.treatments).toEqual([])
    const before = await db('treatments').orderBy('id')

    await migration.up(db)

    const after = await db('treatments').orderBy('id')
    const strip = (rows) => rows.map(({ updated_at: _u, ...row }) => row)
    expect(strip(after)).toEqual(strip(before))
    const stamp = (rows, id) => new Date(rows.find((r) => r.id === id).updated_at).getTime()
    expect(stamp(after, one)).toBe(stamp(before, one))
    expect(stamp(after, two)).toBeGreaterThan(Date.now() - HOUR)

    const { treatments } = (await get(`/api/sync/pull?since=${since}`)).body
    expect(treatments.map((t) => t.id)).toEqual([two])
    expect(treatments[0].medications).toHaveLength(2)
  })
})
