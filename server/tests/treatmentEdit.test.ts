// Phase 28: a treatment can be edited, alone or as a whole group. New medicines or
// a new date recompute the withdrawal; milk in the new window is marked discarded.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken, workerTokenWith, workerIdFor } = require('./helpers/tokens')

const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const TREAT = ['can_log_treatments']
const DAY = 86_400_000
const secs = (v: any) => Math.floor(new Date(v).getTime() / 1000)
const iso = (v: any) => (v instanceof Date ? v.toISOString() : String(v))

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  await workerTokenWith(TREAT)
})

afterAll(() => db.destroy())

// ─── Factories ─────────────────────────────────────────────────────────────────

async function createAnimal(overrides: Record<string, unknown> = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `TE-${id.slice(0, 6)}`,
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
    name: `TeMed-${id.slice(0, 6)}`,
    withdrawal_milk_hours: 0,
    withdrawal_milk_days: 0,
    withdrawal_meat_hours: 0,
    withdrawal_meat_days: 0,
    is_active: true,
    created_at: now,
    updated_at: now,
    ...overrides,
  })
  return id
}

async function milk(animalId: string, date: string, overrides: Record<string, unknown> = {}) {
  const id = randomUUID()
  await db('milk_records').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    recorded_by: ADMIN_ID,
    session: 'morning',
    litres: 10,
    recording_date: date,
    milk_discarded: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  })
  return id
}

const DATE = '2026-11-02T08:00:00.000Z'

async function treat(animalId: string, medIds: string[], token = adminToken(), extra = {}) {
  const res = await request(app)
    .post('/api/treatments')
    .set('Authorization', token)
    .send({
      animal_id: animalId,
      medications: medIds.map((m) => ({ medication_id: m, dosage: '5ml' })),
      treatment_date: DATE,
      ...extra,
    })
  expect(res.status).toBe(201)
  return res.body
}

async function treatGroup(animalIds: string[], medId: string, totalCost: number | null = null) {
  const batchId = randomUUID()
  const res = await request(app)
    .post('/api/treatments/batch')
    .set('Authorization', adminToken())
    .send({
      batch_id: batchId,
      treatments: animalIds.map((animal_id) => ({ animal_id })),
      medications: [{ medication_id: medId }],
      total_cost: totalCost,
      treatment_date: DATE,
    })
  expect(res.status).toBe(201)
  return batchId
}

const patch = (id: string, body: Record<string, unknown>, token = adminToken()) =>
  request(app).patch(`/api/treatments/${id}`).set('Authorization', token).send(body)

const patchBatch = (batchId: string, body: Record<string, unknown>, token = adminToken()) =>
  request(app).patch(`/api/treatments/batch/${batchId}`).set('Authorization', token).send(body)

const row = (id: string) => db('treatments').where({ id }).first()

// ─── Single edit ───────────────────────────────────────────────────────────────

describe('PATCH /api/treatments/:id', () => {
  it('a new medicine gives new ends and new junction rows', async () => {
    const animalId = await createAnimal()
    const t = await treat(animalId, [await createMedication({ withdrawal_milk_days: 1 })])
    const longer = await createMedication({ withdrawal_milk_days: 4, withdrawal_meat_days: 10 })

    const res = await patch(t.id, { medications: [{ medication_id: longer, dosage: '10ml' }] })
    expect(res.status).toBe(200)
    expect(res.body.medications).toHaveLength(1)
    expect(res.body.medications[0]).toMatchObject({ medication_id: longer, dosage: '10ml' })
    const after = await row(t.id)
    expect(after.medication_id).toBe(longer)
    expect(secs(after.withdrawal_end_milk)).toBe(secs(Date.parse(DATE) + 4 * DAY))
    expect(secs(after.withdrawal_end_meat)).toBe(secs(Date.parse(DATE) + 10 * DAY))
    const junctions = await db('treatment_medications').where({ treatment_id: t.id })
    expect(junctions.map((j: any) => j.medication_id)).toEqual([longer])
  })

  it('a new date/time moves the ends', async () => {
    const animalId = await createAnimal()
    const t = await treat(animalId, [await createMedication({ withdrawal_milk_days: 2 })])
    const later = '2026-11-05T15:30:00.000Z'
    const res = await patch(t.id, { treatment_date: later })
    expect(res.status).toBe(200)
    expect(secs((await row(t.id)).withdrawal_end_milk)).toBe(secs(Date.parse(later) + 2 * DAY))
  })

  it('a male animal gets no milk end and no milk is discarded', async () => {
    const animalId = await createAnimal({ sex: 'male' })
    const t = await treat(animalId, [await createMedication()])
    await milk(animalId, '2026-11-03')
    const res = await patch(t.id, {
      medications: [{ medication_id: await createMedication({ withdrawal_milk_days: 5 }) }],
    })
    expect(res.status).toBe(200)
    expect((await row(t.id)).withdrawal_end_milk).toBeNull()
    expect(res.body.discarded_milk).toEqual([])
  })

  it('keeps a medicine deactivated since; a new inactive one is refused', async () => {
    const animalId = await createAnimal()
    const med = await createMedication({ withdrawal_milk_days: 1 })
    const t = await treat(animalId, [med])
    await db('medications').where({ id: med }).update({ is_active: false })

    expect((await patch(t.id, { treatment_date: '2026-11-03T08:00:00.000Z' })).status).toBe(200)
    const inactive = await createMedication({ is_active: false })
    const res = await patch(t.id, {
      medications: [{ medication_id: med }, { medication_id: inactive }],
    })
    expect(res.status).toBe(404)
  })

  it("the issue must be one of the same animal's", async () => {
    const animalId = await createAnimal()
    const t = await treat(animalId, [await createMedication()])
    const otherIssue = randomUUID()
    await db('health_issues').insert({
      id: otherIssue,
      farm_id: DEFAULT_FARM_ID,
      animal_id: await createAnimal(),
      reported_by: ADMIN_ID,
      issue_types: JSON.stringify(['mastitis']),
      severity: 'low',
      observed_at: DATE,
      status: 'open',
      created_at: DATE,
      updated_at: DATE,
    })
    expect((await patch(t.id, { health_issue_id: otherIssue })).status).toBe(400)
    expect((await patch(t.id, { health_issue_id: randomUUID() })).status).toBe(404)
  })

  it('linking an issue needs the issue permission too', async () => {
    const token = await workerTokenWith(TREAT)
    const animalId = await createAnimal()
    const mine = await treat(animalId, [await createMedication()], token)
    const issueId = randomUUID()
    await db('health_issues').insert({
      id: issueId,
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalId,
      reported_by: ADMIN_ID,
      issue_types: JSON.stringify(['mastitis']),
      severity: 'low',
      observed_at: DATE,
      status: 'open',
      created_at: DATE,
      updated_at: DATE,
    })
    expect((await patch(mine.id, { health_issue_id: issueId }, token)).status).toBe(403)
    expect((await patch(mine.id, { health_issue_id: issueId })).status).toBe(200)
  })

  it('animal and batch are locked (400 ANIMAL_LOCKED)', async () => {
    const t = await treat(await createAnimal(), [await createMedication()])
    const a = await patch(t.id, { animal_id: await createAnimal() })
    expect(a.status).toBe(400)
    expect(a.body.code).toBe('ANIMAL_LOCKED')
    expect((await patch(t.id, { batch_id: randomUUID() })).body.code).toBe('ANIMAL_LOCKED')
  })

  it('needs at least one medicine', async () => {
    const t = await treat(await createAnimal(), [await createMedication()])
    expect((await patch(t.id, { medications: [] })).status).toBe(400)
  })

  it("the worker who gave it can edit it; another worker can't", async () => {
    const token = await workerTokenWith(TREAT)
    const mine = await treat(await createAnimal(), [await createMedication()], token)
    expect(mine.administered_by).toBe(workerIdFor(TREAT))
    expect((await patch(mine.id, { notes: 'Mine' }, token)).status).toBe(200)
    const admins = await treat(await createAnimal(), [await createMedication()])
    expect((await patch(admins.id, { notes: 'Not mine' }, token)).status).toBe(403)
  })

  it('discards milk from the treatment date to the new end, with reason + audit', async () => {
    const animalId = await createAnimal()
    const t = await treat(animalId, [await createMedication({ withdrawal_milk_days: 1 })])
    // Saved before the edit: the window is 2026-11-02 .. 2026-11-03 now
    const inOld = await milk(animalId, '2026-11-03', {
      milk_discarded: true,
      discard_reason: 'Already',
    })
    const inNew = await milk(animalId, '2026-11-05')
    const after = await milk(animalId, '2026-11-09')

    const res = await patch(t.id, {
      medications: [{ medication_id: await createMedication({ withdrawal_milk_days: 4 }) }],
    })
    expect(res.status).toBe(200)
    expect(res.body.discarded_milk.map((m: any) => m.id)).toEqual([inNew])
    const rec = await db('milk_records').where({ id: inNew }).first()
    expect(Boolean(rec.milk_discarded)).toBe(true)
    expect(rec.discard_reason).toContain('2026-11-06')
    expect((await db('milk_records').where({ id: inOld }).first()).discard_reason).toBe('Already')
    expect(Boolean((await db('milk_records').where({ id: after }).first()).milk_discarded)).toBe(
      false
    )
    const audit = await db('audit_log').where({ entity_id: inNew, action: 'update' }).first()
    expect(JSON.parse(audit.new_values)._withdrawal_change).toBe(`treatment:${t.id}`)
  })

  it('calf milk in the longer window becomes withdrawal milk, but is not counted as newly discarded (Phase 29)', async () => {
    const animalId = await createAnimal()
    const t = await treat(animalId, [await createMedication({ withdrawal_milk_days: 1 })])
    const calf = await milk(animalId, '2026-11-05', { milk_discarded: true, milk_use: 'calf' })
    const used = await milk(animalId, '2026-11-05', { session: 'afternoon', milk_use: 'used' })

    const res = await patch(t.id, {
      medications: [{ medication_id: await createMedication({ withdrawal_milk_days: 4 }) }],
    })
    expect(res.status).toBe(200)
    expect(res.body.discarded_milk.map((m: any) => m.id)).toEqual([used])
    for (const id of [calf, used]) {
      const rec = await db('milk_records').where({ id }).first()
      expect(rec.milk_use).toBe('withdrawal')
      expect(Boolean(rec.milk_discarded)).toBe(true)
      expect(rec.discard_reason).toContain('2026-11-06')
    }
    const audit = await db('audit_log').where({ entity_id: calf, action: 'update' }).first()
    expect(JSON.parse(audit.old_values).milk_use).toBe('calf')
  })

  it('a shorter withdrawal un-discards nothing', async () => {
    const animalId = await createAnimal()
    const t = await treat(animalId, [await createMedication({ withdrawal_milk_days: 5 })])
    const discarded = await milk(animalId, '2026-11-06', { milk_discarded: true })
    const res = await patch(t.id, {
      medications: [{ medication_id: await createMedication({ withdrawal_milk_days: 1 }) }],
    })
    expect(res.status).toBe(200)
    expect(
      Boolean((await db('milk_records').where({ id: discarded }).first()).milk_discarded)
    ).toBe(true)
  })

  it('writes an update audit row incl. the medicines', async () => {
    const t = await treat(await createAnimal(), [await createMedication()])
    const med2 = await createMedication()
    await patch(t.id, { medications: [{ medication_id: med2 }], notes: 'Changed' })
    const audit = await db('audit_log')
      .where({ entity_id: t.id, action: 'update' })
      .orderBy('created_at', 'desc')
      .first()
    const after = JSON.parse(audit.new_values)
    expect(after.notes).toBe('Changed')
    expect(after.medications).toEqual([{ medication_id: med2, dosage: null }])
    expect(JSON.parse(audit.old_values).medications).toHaveLength(1)
  })

  it('a full cached record with unchanged fields only applies the change', async () => {
    const t = await treat(await createAnimal(), [
      await createMedication({ withdrawal_milk_days: 2 }),
    ])
    const cached = (
      await request(app).get(`/api/treatments/${t.id}`).set('Authorization', adminToken())
    ).body
    const res = await patch(t.id, { ...cached, notes: 'Only this' })
    expect(res.status).toBe(200)
    expect(res.body.notes).toBe('Only this')
    expect(secs(res.body.withdrawal_end_milk)).toBe(secs(cached.withdrawal_end_milk))
  })

  it('one member of a group edited alone keeps its batch; the others stay', async () => {
    const med = await createMedication()
    const a1 = await createAnimal()
    const a2 = await createAnimal()
    const batchId = await treatGroup([a1, a2], med, 30)
    const [first, second] = await db('treatments').where({ batch_id: batchId }).orderBy('id')
    const res = await patch(first.id, { cost: 99 })
    expect(res.status).toBe(200)
    expect((await row(first.id)).batch_id).toBe(batchId)
    expect(Number((await row(first.id)).cost)).toBe(99)
    expect(Number((await row(second.id)).cost)).toBe(15)
  })

  it('sync push applies an edit; a stale one becomes a conflict', async () => {
    const t = await treat(await createAnimal(), [await createMedication()])
    const base = iso((await row(t.id)).updated_at)
    const push = (data: Record<string, unknown>, baseUpdatedAt: string) =>
      request(app)
        .post('/api/sync/push')
        .set('Authorization', adminToken())
        .send({
          deviceId: randomUUID(),
          changes: [{ entityType: 'treatments', action: 'update', id: t.id, data, baseUpdatedAt }],
        })
    const ok = await push({ notes: 'Device' }, base)
    expect(ok.body.results[0].status).toBe('applied')
    expect(ok.body.results[0].serverData.notes).toBe('Device')
    const stale = await push({ notes: 'Old copy' }, '2020-01-01T00:00:00.000Z')
    expect(stale.body.results[0].status).toBe('conflict')
    expect((await row(t.id)).notes).toBe('Device')
  })
})

// ─── Group edit ────────────────────────────────────────────────────────────────

describe('PATCH /api/treatments/batch/:batchId', () => {
  it('changes every row and splits the total cost again', async () => {
    const a1 = await createAnimal()
    const a2 = await createAnimal()
    const a3 = await createAnimal()
    const batchId = await treatGroup([a1, a2, a3], await createMedication(), 30)
    const longer = await createMedication({ withdrawal_milk_days: 3 })

    const res = await patchBatch(batchId, {
      medications: [{ medication_id: longer }],
      total_cost: 100,
      notes: 'Group',
    })
    expect(res.status).toBe(200)
    expect(res.body.count).toBe(3)
    const rows = await db('treatments')
      .where({ batch_id: batchId })
      .orderBy('created_at')
      .orderBy('id')
    expect(rows.map((r: any) => Number(r.cost))).toEqual([33.34, 33.33, 33.33])
    for (const r of rows) {
      expect(r.medication_id).toBe(longer)
      expect(r.notes).toBe('Group')
      expect(secs(r.withdrawal_end_milk)).toBe(secs(Date.parse(DATE) + 3 * DAY))
    }
  })

  it('one bad row changes nothing', async () => {
    const a1 = await createAnimal()
    const a2 = await createAnimal()
    const med = await createMedication()
    const batchId = await treatGroup([a1, a2], med)
    // An inactive new medicine: refused on the first row, so no row changes
    const inactive = await createMedication({ is_active: false })
    const res = await patchBatch(batchId, {
      medications: [{ medication_id: inactive }],
      notes: 'x',
    })
    expect(res.status).toBe(404)
    const rows = await db('treatments').where({ batch_id: batchId })
    for (const r of rows) {
      expect(r.medication_id).toBe(med)
      expect(r.notes).toBeNull()
    }
  })

  it("a worker can't edit a group with rows of others", async () => {
    const token = await workerTokenWith(TREAT)
    const batchId = await treatGroup(
      [await createAnimal(), await createAnimal()],
      await createMedication()
    )
    expect((await patchBatch(batchId, { notes: 'x' }, token)).status).toBe(403)
  })

  it('refuses an issue link, a per-row cost and the animal', async () => {
    const batchId = await treatGroup([await createAnimal()], await createMedication())
    expect((await patchBatch(batchId, { health_issue_id: randomUUID() })).status).toBe(400)
    expect((await patchBatch(batchId, { cost: 5 })).status).toBe(400)
    expect((await patchBatch(batchId, { animal_id: randomUUID() })).body.code).toBe('ANIMAL_LOCKED')
    expect((await patchBatch(randomUUID(), { notes: 'x' })).status).toBe(404)
  })

  it('returns the discarded milk of every animal', async () => {
    const a1 = await createAnimal()
    const a2 = await createAnimal()
    const batchId = await treatGroup([a1, a2], await createMedication())
    const m1 = await milk(a1, '2026-11-03')
    const m2 = await milk(a2, '2026-11-04')
    const res = await patchBatch(batchId, {
      medications: [{ medication_id: await createMedication({ withdrawal_milk_days: 3 }) }],
    })
    expect(res.status).toBe(200)
    expect(res.body.discarded_milk.map((m: any) => m.id).sort()).toEqual([m1, m2].sort())
  })
})
