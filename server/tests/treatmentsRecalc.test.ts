// Phase 27: a medicine's withdrawal change moves running withdrawals and discards
// milk recorded in the days a longer withdrawal adds (REST and /api/sync/push).
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, seedFarm, DEFAULT_FARM_ID, ADMIN_ID } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')

const DAY = 24 * 3600_000
const at = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY)
const iso = (offsetDays: number) => at(offsetDays).toISOString()
const dateOf = (offsetDays: number) => iso(offsetDays).slice(0, 10)
const ms = (v: unknown) => (v == null ? null : new Date(v as string).getTime())
/** Same moment to the second (MySQL DATETIME drops milliseconds). */
const secs = (v: unknown) => (v == null ? null : Math.floor((ms(v) as number) / 1000))
/** The end a withdrawal of `days` gives, from the treatment's stored date. */
const endAfter = (t: any, days: number) => secs((ms(t.treatment_date) as number) + days * DAY)

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

// ── Factories ────────────────────────────────────────────────────

async function createAnimal(overrides: Record<string, unknown> = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `RC-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    life_phase_override: overrides.sex === 'male' ? null : 'cow',
    ...overrides,
  })
  return id
}

async function createMedication(overrides: Record<string, unknown> = {}) {
  const id = randomUUID()
  const now = new Date().toISOString()
  await db('medications').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    name: `RcMed-${id.slice(0, 6)}`,
    withdrawal_milk_hours: 0,
    withdrawal_milk_days: 3,
    withdrawal_meat_hours: 0,
    withdrawal_meat_days: 0,
    is_active: true,
    created_at: now,
    updated_at: now,
    ...overrides,
  })
  return id
}

async function treat(animalId: string, medIds: string[], offsetDays: number) {
  const res = await request(app)
    .post('/api/treatments')
    .set('Authorization', adminToken())
    .send({
      animal_id: animalId,
      medications: medIds.map((medication_id) => ({ medication_id })),
      treatment_date: iso(offsetDays),
    })
  expect(res.status).toBe(201)
  return res.body.id as string
}

async function milk(animalId: string, offsetDays: number, overrides: Record<string, unknown> = {}) {
  const id = randomUUID()
  await db('milk_records').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    recorded_by: ADMIN_ID,
    session: 'morning',
    litres: 11.5,
    recording_date: dateOf(offsetDays),
    milk_discarded: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  })
  return id
}

const putMed = (id: string, patch: Record<string, unknown>) =>
  request(app).put(`/api/medications/${id}`).set('Authorization', adminToken()).send(patch)

const treatment = (id: string) => db('treatments').where({ id }).first()
const milkRow = (id: string) => db('milk_records').where({ id }).first()

// ── Longer, shorter, finished ────────────────────────────────────

describe('PUT /api/medications/:id withdrawal follow-through', () => {
  it('a longer milk withdrawal moves a running treatment 2 days later', async () => {
    const animal = await createAnimal()
    const med = await createMedication()
    const tid = await treat(animal, [med], -1)
    const before = await treatment(tid)

    const res = await putMed(med, { withdrawal_milk_days: 5 })
    expect(res.status).toBe(200)
    expect(res.body.withdrawal_milk_days).toBe(5)
    expect(res.body.withdrawal_recalc.treatments).toBe(1)
    expect(res.body.withdrawal_recalc.animals[0]).toMatchObject({ id: animal, treatment_id: tid })

    const after = await treatment(tid)
    expect(secs(after.withdrawal_end_milk)).toBe(
      secs((ms(before.withdrawal_end_milk) as number) + 2 * DAY)
    )
    const audit = await db('audit_log')
      .where({ entity_type: 'treatment', entity_id: tid, action: 'update' })
      .first()
    expect(String(audit.new_values)).toContain(med)
  })

  it('leaves a finished treatment as it was given', async () => {
    const animal = await createAnimal()
    const med = await createMedication()
    const tid = await treat(animal, [med], -30)
    const before = await treatment(tid)

    const res = await putMed(med, { withdrawal_milk_days: 5 })
    expect(res.body.withdrawal_recalc.treatments).toBe(0)
    expect(secs((await treatment(tid)).withdrawal_end_milk)).toBe(secs(before.withdrawal_end_milk))
  })

  it('a shorter withdrawal ends earlier and un-discards nothing', async () => {
    const animal = await createAnimal()
    const med = await createMedication({ withdrawal_milk_days: 5 })
    const tid = await treat(animal, [med], -1)
    const discarded = await milk(animal, 0, {
      milk_discarded: true,
      discard_reason: 'Medication withdrawal until x',
    })

    const res = await putMed(med, { withdrawal_milk_days: 2 })
    expect(res.body.withdrawal_recalc.treatments).toBe(1)
    expect(secs((await treatment(tid)).withdrawal_end_milk)).toBe(endAfter(await treatment(tid), 2))
    expect(Boolean((await milkRow(discarded)).milk_discarded)).toBe(true)
  })

  it('discards milk in the added days only, and new milk on those days at capture', async () => {
    const animal = await createAnimal()
    const med = await createMedication() // 3 days: ended yesterday
    const tid = await treat(animal, [med], -4)
    const beforeWindow = await milk(animal, -3) // before the old end: not in the added days
    const yesterday = await milk(animal, -1)
    const today = await milk(animal, 0)
    const already = await milk(animal, 0, {
      session: 'afternoon',
      milk_discarded: true,
      discard_reason: 'Mastitis',
    })

    const res = await putMed(med, { withdrawal_milk_days: 6 }) // now ends in 2 days
    const recalc = res.body.withdrawal_recalc
    expect(recalc.treatments).toBe(1)
    expect(recalc.discarded_milk.map((r: any) => r.id).sort()).toEqual([yesterday, today].sort())
    expect(recalc.discarded_milk[0]).toMatchObject({ animal_id: animal, litres: 11.5 })

    const end = (await treatment(tid)).withdrawal_end_milk
    const endDate = new Date(end).toISOString().slice(0, 10)
    for (const id of [yesterday, today]) {
      const row = await milkRow(id)
      expect(Boolean(row.milk_discarded)).toBe(true)
      expect(row.discard_reason).toBe(`Medication withdrawal until ${endDate}`)
    }
    expect(Boolean((await milkRow(beforeWindow)).milk_discarded)).toBe(false)
    expect((await milkRow(already)).discard_reason).toBe('Mastitis')
    const milkAudit = await db('audit_log')
      .where({ entity_type: 'milk_record', entity_id: today, action: 'update' })
      .first()
    expect(String(milkAudit.new_values)).toContain('_withdrawal_change')

    // Captured now, inside the new withdrawal: discarded on arrival
    const fresh = await request(app)
      .post('/api/milk-records')
      .set('Authorization', adminToken())
      .send({ animal_id: animal, session: 'evening', litres: 9, recording_date: dateOf(0) })
    expect(fresh.status).toBe(201)
    expect(Boolean(fresh.body.milk_discarded)).toBe(true)
  })
})

// ── Which medicines and animals count ────────────────────────────

describe('withdrawal follow-through: medicines and animals', () => {
  it('a treatment with two medicines keeps the later end of the two', async () => {
    const animal = await createAnimal()
    const a = await createMedication()
    const b = await createMedication({ withdrawal_milk_days: 5 })
    const tid = await treat(animal, [a, b], -1)
    const before = await treatment(tid)

    const unchanged = await putMed(a, { withdrawal_milk_days: 4 })
    expect(unchanged.body.withdrawal_recalc.treatments).toBe(0)
    expect(secs((await treatment(tid)).withdrawal_end_milk)).toBe(secs(before.withdrawal_end_milk))

    const longer = await putMed(a, { withdrawal_milk_days: 7 })
    expect(longer.body.withdrawal_recalc.treatments).toBe(1)
    expect(secs((await treatment(tid)).withdrawal_end_milk)).toBe(endAfter(before, 7))
  })

  it('a deactivated medicine still on the treatment counts', async () => {
    const animal = await createAnimal()
    const a = await createMedication()
    const b = await createMedication({ withdrawal_milk_days: 5 })
    const tid = await treat(animal, [a, b], -1)
    const before = await treatment(tid)
    await request(app).delete(`/api/medications/${b}`).set('Authorization', adminToken())

    const res = await putMed(a, { withdrawal_milk_days: 4 })
    expect(res.body.withdrawal_recalc.treatments).toBe(0)
    expect(secs((await treatment(tid)).withdrawal_end_milk)).toBe(secs(before.withdrawal_end_milk))
  })

  it("a male's treatment keeps no milk end; meat moves", async () => {
    const bull = await createAnimal({ sex: 'male' })
    const med = await createMedication({ withdrawal_meat_days: 10 })
    const tid = await treat(bull, [med], -1)

    const res = await putMed(med, { withdrawal_milk_days: 6, withdrawal_meat_days: 20 })
    expect(res.body.withdrawal_recalc.treatments).toBe(1)
    const after = await treatment(tid)
    expect(after.withdrawal_end_milk).toBeNull()
    expect(secs(after.withdrawal_end_meat)).toBe(endAfter(after, 20))
  })

  it('a cow treated while milking keeps her milk withdrawal after a phase change', async () => {
    const animal = await createAnimal()
    const med = await createMedication()
    const tid = await treat(animal, [med], -1)
    await db('animals').where({ id: animal }).update({ life_phase_override: 'heifer' })

    const res = await putMed(med, { withdrawal_milk_days: 5 })
    expect(res.body.withdrawal_recalc.treatments).toBe(1)
    const after = await treatment(tid)
    expect(secs(after.withdrawal_end_milk)).toBe(endAfter(after, 5))
  })

  it('a meat-only change leaves the milk end', async () => {
    const animal = await createAnimal()
    const med = await createMedication({ withdrawal_meat_days: 10 })
    const tid = await treat(animal, [med], -1)
    const before = await treatment(tid)

    const res = await putMed(med, { withdrawal_meat_days: 12 })
    expect(res.body.withdrawal_recalc.treatments).toBe(1)
    const after = await treatment(tid)
    expect(secs(after.withdrawal_end_milk)).toBe(secs(before.withdrawal_end_milk))
    expect(secs(after.withdrawal_end_meat)).toBe(endAfter(after, 12))
  })

  it('a name-only edit runs nothing and adds no field', async () => {
    const animal = await createAnimal()
    const med = await createMedication()
    const tid = await treat(animal, [med], -1)
    const before = await treatment(tid)

    const res = await putMed(med, { name: `Renamed-${med.slice(0, 6)}` })
    expect(res.status).toBe(200)
    expect(res.body.withdrawal_recalc).toBeUndefined()
    expect((await treatment(tid)).updated_at).toEqual(before.updated_at)
  })

  it("a deleted animal's treatment and another farm's rows stay", async () => {
    const gone = await createAnimal()
    const med = await createMedication()
    const goneTid = await treat(gone, [med], -1)
    await db('animals').where({ id: gone }).update({ deleted_at: new Date().toISOString() })

    const otherFarm = await seedFarm(db, `RC${Date.now() % 100000}`, 'Recalc Other')
    const otherAnimal = randomUUID()
    await db('animals').insert({
      id: otherAnimal,
      farm_id: otherFarm,
      tag_number: `RCO-${otherAnimal.slice(0, 6)}`,
      sex: 'female',
      status: 'active',
      life_phase_override: 'cow',
    })
    const otherTid = randomUUID()
    const end = iso(2)
    await db('treatments').insert({
      id: otherTid,
      farm_id: otherFarm,
      animal_id: otherAnimal,
      medication_id: med,
      administered_by: ADMIN_ID,
      treatment_date: iso(-1),
      withdrawal_end_milk: end,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    const goneBefore = await treatment(goneTid)

    const res = await putMed(med, { withdrawal_milk_days: 5 })
    expect(res.body.withdrawal_recalc.treatments).toBe(0)
    expect(secs((await treatment(goneTid)).withdrawal_end_milk)).toBe(
      secs(goneBefore.withdrawal_end_milk)
    )
    expect(secs((await treatment(otherTid)).withdrawal_end_milk)).toBe(secs(end))
  })
})

// ── Devices: pull and push ───────────────────────────────────────

describe('withdrawal follow-through reaches devices', () => {
  it('changed treatments and discarded milk come back on an incremental pull', async () => {
    const animal = await createAnimal()
    const med = await createMedication()
    const tid = await treat(animal, [med], -4)
    const today = await milk(animal, 0)
    const since = new Date(Date.now() - 1000).toISOString()
    await new Promise((r) => setTimeout(r, 1100))

    await putMed(med, { withdrawal_milk_days: 6 })
    const pull = await request(app)
      .get('/api/sync/pull')
      .query({ since })
      .set('Authorization', adminToken())
    expect(pull.status).toBe(200)
    expect(pull.body.treatments.map((t: any) => t.id)).toContain(tid)
    expect(pull.body.milkRecords.map((m: any) => m.id)).toContain(today)
  })

  it('the same change pushed from a device recalculates, and the device row stays plain', async () => {
    const animal = await createAnimal()
    const med = await createMedication()
    const tid = await treat(animal, [med], -1)
    const before = await treatment(tid)
    const base = (await db('medications').where({ id: med }).first()).updated_at

    const res = await request(app)
      .post('/api/sync/push')
      .set('Authorization', adminToken())
      .send({
        deviceId: randomUUID(),
        changes: [
          {
            entityType: 'medications',
            action: 'update',
            id: med,
            data: { withdrawal_milk_days: 5 },
            baseUpdatedAt: base instanceof Date ? base.toISOString() : base,
          },
        ],
      })
    expect(res.status).toBe(200)
    expect(res.body.results[0].status).toBe('applied')
    expect(res.body.results[0].serverData?.withdrawal_recalc).toBeUndefined()
    expect(secs((await treatment(tid)).withdrawal_end_milk)).toBe(
      secs((ms(before.withdrawal_end_milk) as number) + 2 * DAY)
    )
  })
})
