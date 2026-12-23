// Phase 29 (plans/usable-milk.md): milk_records.milk_use and its input rules.
// milk_discarded is true exactly for 'calf' and 'withdrawal'; withdrawal wins.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { ADMIN_ID, DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')
const { adminToken, workerTokenWith, workerIdFor } = require('./helpers/tokens')

const MILK = ['can_record_milk']
const DAY = 86_400_000
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString()

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  await workerTokenWith(MILK)
})

afterAll(() => db.destroy())

async function createAnimal() {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `MU-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
  })
  return id
}

/** A milk withdrawal running now: treated yesterday, over in two days. */
async function onWithdrawal(animalId: string) {
  const medicationId = randomUUID()
  await db('medications').insert({
    id: medicationId,
    farm_id: DEFAULT_FARM_ID,
    name: `MU-Med-${medicationId.slice(0, 6)}`,
    withdrawal_milk_hours: 72,
    withdrawal_meat_days: 0,
    is_active: true,
    created_at: iso(),
    updated_at: iso(),
  })
  await db('treatments').insert({
    id: randomUUID(),
    medication_id: medicationId,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    administered_by: ADMIN_ID,
    treatment_date: iso(-DAY),
    withdrawal_end_milk: iso(2 * DAY),
    created_at: iso(),
    updated_at: iso(),
  })
}

let dateSeq = 0
/** A new date per milking, so no two tests clash on one cow/session/day. */
const nextDate = () => `2026-03-${String((dateSeq++ % 28) + 1).padStart(2, '0')}`

const post = async (body: Record<string, unknown>, token = adminToken()) =>
  request(app)
    .post('/api/milk-records')
    .set('Authorization', token)
    .send({ session: 'morning', litres: 10, recording_date: nextDate(), ...body })

const put = (id: string, body: Record<string, unknown>, token: string = adminToken()) =>
  request(app).put(`/api/milk-records/${id}`).set('Authorization', token).send(body)

const row = (id: string) => db('milk_records').where({ id }).first()

const push = (changes: unknown[], token = adminToken()) =>
  request(app).post('/api/sync/push').set('Authorization', token).send({
    deviceId: randomUUID(),
    changes,
  })

describe('each milk use sets the discard flag', () => {
  it.each([
    [null, false],
    ['used', false],
    ['calf', true],
    ['withdrawal', true],
  ])('%s → milk_discarded %s', async (use, discarded) => {
    const res = await post({ animal_id: await createAnimal(), milk_use: use })
    expect(res.status).toBe(201)
    const saved = await row(res.body.id)
    expect(saved.milk_use).toBe(use)
    expect(Boolean(saved.milk_discarded)).toBe(discarded)
  })

  it('a sent use wins over a sent flag; calf milk has no reason', async () => {
    const res = await post({
      animal_id: await createAnimal(),
      milk_use: 'calf',
      milk_discarded: false,
      discard_reason: 'typed',
    })
    const saved = await row(res.body.id)
    expect(Boolean(saved.milk_discarded)).toBe(true)
    expect(saved.discard_reason).toBeNull()
  })

  it('refuses an unknown use', async () => {
    const res = await post({ animal_id: await createAnimal(), milk_use: 'tank' })
    expect(res.status).toBe(400)
  })
})

describe('withdrawal wins', () => {
  it.each(['calf', 'used', null])(
    '%s on a cow on withdrawal is saved as withdrawal',
    async (use) => {
      const animalId = await createAnimal()
      await onWithdrawal(animalId)
      const res = await post({ animal_id: animalId, milk_use: use })
      const saved = await row(res.body.id)
      expect(saved.milk_use).toBe('withdrawal')
      expect(Boolean(saved.milk_discarded)).toBe(true)
      expect(saved.discard_reason).toMatch(/^Medication withdrawal until /)
    }
  )

  it('a later Use on a record under withdrawal stays withdrawal', async () => {
    const animalId = await createAnimal()
    await onWithdrawal(animalId)
    const { body } = await post({ animal_id: animalId, milk_use: 'calf' })
    expect((await put(body.id, { milk_use: 'used' })).status).toBe(200)
    expect((await row(body.id)).milk_use).toBe('withdrawal')
  })

  it('leaving withdrawal (none running) clears the reason', async () => {
    const { body } = await post({
      animal_id: await createAnimal(),
      milk_use: 'withdrawal',
      discard_reason: 'Medication withdrawal until 2026-03-09',
    })
    expect((await put(body.id, { milk_use: 'calf' })).status).toBe(200)
    const saved = await row(body.id)
    expect(saved.milk_use).toBe('calf')
    expect(Boolean(saved.milk_discarded)).toBe(true)
    expect(saved.discard_reason).toBeNull()
  })
})

describe('withdrawal milk marked after it was saved stays withdrawal (review fix)', () => {
  const REASON = 'Medication withdrawal until 2026-03-20'
  /** A milker's milking, then marked as withdrawal milk later (treatment, longer withdrawal). */
  async function markedLater() {
    const owner = await workerTokenWith(MILK)
    const { body } = await post({ animal_id: await createAnimal(), milk_use: null }, owner)
    await db('milk_records')
      .where({ id: body.id })
      .update({ milk_use: 'withdrawal', milk_discarded: true, discard_reason: REASON })
    return { id: body.id, owner }
  }
  const stillWithdrawal = async (id: string) => {
    const saved = await row(id)
    expect(saved.milk_use).toBe('withdrawal')
    expect(Boolean(saved.milk_discarded)).toBe(true)
    expect(saved.discard_reason).toBe(REASON)
    return saved
  }

  it.each(['used', 'calf', null])('another milker sending %s changes nothing', async (use) => {
    const { id } = await markedLater()
    const other = await workerTokenWith(['can_record_milk', 'can_log_issues'])
    expect((await put(id, { milk_use: use }, other)).status).toBe(200)
    await stillWithdrawal(id)
  })

  it("the recorder's litres edit (sent with milk_use: null) keeps it withdrawal", async () => {
    const { id, owner } = await markedLater()
    const res = await put(id, { litres: 11, milk_use: null, milk_discarded: false }, owner)
    expect(res.status).toBe(200)
    expect(Number((await stillWithdrawal(id)).litres)).toBe(11)
  })

  it('an older app sending milk_discarded: false keeps it withdrawal', async () => {
    const { id, owner } = await markedLater()
    await put(id, { litres: 9, milk_discarded: false, discard_reason: null }, owner)
    await stillWithdrawal(id)
  })

  it('the same through sync push', async () => {
    const { id, owner } = await markedLater()
    const res = await push(
      [{ entityType: 'milkRecords', action: 'update', id, data: { milk_use: 'used' } }],
      owner
    )
    expect(res.body.results[0].status).toBe('applied')
    await stillWithdrawal(id)
  })

  it('an admin may still take it out of withdrawal', async () => {
    const { id } = await markedLater()
    expect((await put(id, { milk_use: 'used' })).status).toBe(200)
    expect((await row(id)).milk_use).toBe('used')
  })
})

describe('an older app (no milk_use sent)', () => {
  it('creates a discarded milking as withdrawal', async () => {
    const res = await post({
      animal_id: await createAnimal(),
      milk_discarded: true,
      discard_reason: 'Withdrawal',
    })
    const saved = await row(res.body.id)
    expect(saved.milk_use).toBe('withdrawal')
    expect(saved.discard_reason).toBe('Withdrawal')
  })

  it.each(['calf', 'used'])('a litres edit with milk_discarded: false keeps %s', async (use) => {
    const { body } = await post({ animal_id: await createAnimal(), milk_use: use })
    expect((await put(body.id, { litres: 12, milk_discarded: false })).status).toBe(200)
    const saved = await row(body.id)
    expect(saved.milk_use).toBe(use)
    expect(Number(saved.litres)).toBe(12)
  })

  it('milk_discarded: false on a withdrawal milking (none running) makes it normal', async () => {
    const { body } = await post({ animal_id: await createAnimal(), milk_discarded: true })
    await put(body.id, { milk_discarded: false, discard_reason: null })
    const saved = await row(body.id)
    expect(saved.milk_use).toBeNull()
    expect(Boolean(saved.milk_discarded)).toBe(false)
  })

  it('a litres-only edit leaves the use alone', async () => {
    const { body } = await post({ animal_id: await createAnimal(), milk_use: 'calf' })
    await put(body.id, { litres: 4 })
    expect((await row(body.id)).milk_use).toBe('calf')
  })
})

describe('who may choose Calf or Use', () => {
  it("any milker may change the use of someone else's milking", async () => {
    const { body } = await post({ animal_id: await createAnimal(), milk_use: 'calf' })
    const res = await put(body.id, { milk_use: 'used' }, await workerTokenWith(MILK))
    expect(res.status).toBe(200)
    const saved = await row(body.id)
    expect(saved.milk_use).toBe('used')
    expect(Boolean(saved.milk_discarded)).toBe(false)
  })

  it('litres sent with the use stay with the recorder: someone else gets 403', async () => {
    const { body } = await post({ animal_id: await createAnimal(), milk_use: 'calf' })
    const res = await put(body.id, { milk_use: 'used', litres: 2 }, await workerTokenWith(MILK))
    expect(res.status).toBe(403)
    expect((await row(body.id)).milk_use).toBe('calf')
  })

  it('a worker without can_record_milk gets 403', async () => {
    const { body } = await post({ animal_id: await createAnimal(), milk_use: 'calf' })
    expect((await put(body.id, { milk_use: 'used' }, await workerTokenWith([]))).status).toBe(403)
  })
})

describe('through sync push', () => {
  it('create and update follow the same rules', async () => {
    const animalId = await createAnimal()
    const id = randomUUID()
    const data = {
      id,
      animal_id: animalId,
      session: 'evening',
      litres: 6,
      recording_date: nextDate(),
      milk_use: 'calf',
    }
    const token = await workerTokenWith(MILK)
    let res = await push([{ entityType: 'milkRecords', action: 'create', id, data }], token)
    expect(res.body.results[0].status).toBe('applied')
    let saved = await row(id)
    expect(saved.milk_use).toBe('calf')
    expect(saved.recorded_by).toBe(workerIdFor(MILK))

    // An older app's litres edit
    res = await push(
      [
        {
          entityType: 'milkRecords',
          action: 'update',
          id,
          data: { litres: 7, milk_discarded: false },
        },
      ],
      token
    )
    expect(res.body.results[0].status).toBe('applied')
    saved = await row(id)
    expect(saved.milk_use).toBe('calf')
    expect(Number(saved.litres)).toBe(7)

    // Another milker (the admin here) chooses Use
    res = await push([
      { entityType: 'milkRecords', action: 'update', id, data: { milk_use: 'used' } },
    ])
    expect(res.body.results[0].status).toBe('applied')
    saved = await row(id)
    expect(saved.milk_use).toBe('used')
    expect(Boolean(saved.milk_discarded)).toBe(false)
  })

  it('withdrawal wins on a create from the device', async () => {
    const animalId = await createAnimal()
    await onWithdrawal(animalId)
    const id = randomUUID()
    const data = {
      id,
      animal_id: animalId,
      session: 'morning',
      litres: 6,
      recording_date: nextDate(),
      milk_use: 'used',
      captured_at: iso(),
    }
    await push([{ entityType: 'milkRecords', action: 'create', id, data }])
    expect((await row(id)).milk_use).toBe('withdrawal')
  })
})
