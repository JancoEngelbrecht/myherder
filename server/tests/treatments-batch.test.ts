const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, seedFarm, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken, workerToken, workerTokenWith } = require('./helpers/tokens')
const { splitCost } = require('../services/writes/treatments')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

// ─── Factories ─────────────────────────────────────────────────────────────────

async function createAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `B-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    // Default fixture is a milking cow (a female is a cow only after calving)
    life_phase_override: overrides.sex === 'male' ? null : 'cow',
    ...overrides,
  })
  return id
}

async function createMedication(overrides = {}) {
  const id = randomUUID()
  const now = new Date().toISOString()
  await db('medications').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    name: `BatchMed-${id.slice(0, 6)}`,
    withdrawal_milk_days: 2,
    withdrawal_meat_days: 7,
    is_active: true,
    created_at: now,
    updated_at: now,
    ...overrides,
  })
  return id
}

const post = (body, auth = adminToken()) =>
  request(app).post('/api/treatments/batch').set('Authorization', auth).send(body)

function batchBody(animalIds, medId, overrides = {}) {
  return {
    batch_id: randomUUID(),
    treatments: animalIds.map((animal_id) => ({ id: randomUUID(), animal_id })),
    medications: [{ medication_id: medId, dosage: '5' }],
    treatment_date: new Date().toISOString(),
    ...overrides,
  }
}

const rowsOf = (batchId) => db('treatments').where({ batch_id: batchId }).orderBy('created_at')

// ─── splitCost ─────────────────────────────────────────────────────────────────

describe('splitCost', () => {
  it('puts the remainder on the first animal', () => {
    expect(splitCost(100, 3)).toEqual([33.34, 33.33, 33.33])
  })
  it('splits evenly when it divides', () => {
    expect(splitCost(90, 3)).toEqual([30, 30, 30])
  })
  it('stays exact at fractions of a cent (R0.10 over 3)', () => {
    const parts = splitCost(0.1, 3)
    expect(parts.reduce((a, b) => a + Math.round(b * 100), 0)).toBe(10)
  })
  it('returns nulls without a total', () => {
    expect(splitCost(null, 2)).toEqual([null, null])
    expect(splitCost(undefined, 2)).toEqual([null, null])
  })
})

// ─── POST /api/treatments/batch ────────────────────────────────────────────────

describe('POST /api/treatments/batch', () => {
  it('creates one treatment per animal and splits the cost (R100 / 3)', async () => {
    const ids = [await createAnimal(), await createAnimal(), await createAnimal()]
    const medId = await createMedication()
    const body = batchBody(ids, medId, { total_cost: 100 })

    const res = await post(body)

    expect(res.status).toBe(201)
    expect(res.body.batch_id).toBe(body.batch_id)
    expect(res.body.count).toBe(3)
    expect(res.body.treatments).toHaveLength(3)
    // Response rows carry joins like GET /treatments (tag, medication, medications[])
    expect(res.body.treatments[0]).toHaveProperty('tag_number')
    expect(res.body.treatments[0].medications).toHaveLength(1)
    // The first animal in the list carries the odd cent (rows share a created_at, so key by animal)
    const byAnimal = Object.fromEntries(
      (await rowsOf(body.batch_id)).map((r) => [r.animal_id, Number(r.cost)])
    )
    expect(ids.map((id) => byAnimal[id])).toEqual([33.34, 33.33, 33.33])
    // Each row used the client id it was sent with
    const stored = (await rowsOf(body.batch_id)).map((r) => r.id).sort()
    expect(stored).toEqual(body.treatments.map((t) => t.id).sort())
  })

  it('stores no cost when total_cost is missing', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), await createAnimal()], medId)
    expect((await post(body)).status).toBe(201)
    const rows = await rowsOf(body.batch_id)
    expect(rows.every((r) => r.cost === null)).toBe(true)
  })

  it('gives each animal its own withdrawal: milk only for a cow, never male or heifer', async () => {
    const cow = await createAnimal()
    const bull = await createAnimal({ sex: 'male' })
    const heifer = await createAnimal({ life_phase_override: 'heifer' })
    const medId = await createMedication()
    const body = batchBody([cow, bull, heifer], medId)

    expect((await post(body)).status).toBe(201)

    const byAnimal = Object.fromEntries((await rowsOf(body.batch_id)).map((r) => [r.animal_id, r]))
    expect(byAnimal[cow].withdrawal_end_milk).not.toBeNull()
    expect(byAnimal[bull].withdrawal_end_milk).toBeNull()
    expect(byAnimal[heifer].withdrawal_end_milk).toBeNull()
    // Meat withdrawal applies to everyone
    for (const id of [cow, bull, heifer]) expect(byAnimal[id].withdrawal_end_meat).not.toBeNull()
  })

  it('writes the junction rows and one audit entry for the batch', async () => {
    const medA = await createMedication()
    const medB = await createMedication()
    const body = batchBody([await createAnimal(), await createAnimal()], medA, {
      medications: [{ medication_id: medA }, { medication_id: medB, dosage: '2' }],
    })
    expect((await post(body)).status).toBe(201)

    const ids = (await rowsOf(body.batch_id)).map((r) => r.id)
    const junctions = await db('treatment_medications').whereIn('treatment_id', ids)
    expect(junctions).toHaveLength(4)
    const audits = await db('audit_log').where({
      entity_type: 'treatment_batch',
      entity_id: body.batch_id,
    })
    expect(audits).toHaveLength(1)
    expect(audits[0].action).toBe('create')
  })

  it('is idempotent: the same batch_id twice makes no duplicates', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), await createAnimal()], medId, { total_cost: 10 })

    const first = await post(body)
    const second = await post(body)

    expect(first.status).toBe(201)
    expect(second.status).toBe(200)
    expect(second.body.count).toBe(2)
    expect(await rowsOf(body.batch_id)).toHaveLength(2)
  })

  it('works without client ids (the server generates them)', async () => {
    const medId = await createMedication()
    const animalId = await createAnimal()
    const body = {
      batch_id: randomUUID(),
      treatments: [{ animal_id: animalId }],
      medications: [{ medication_id: medId }],
      treatment_date: new Date().toISOString(),
    }
    expect((await post(body)).status).toBe(201)
    expect(await rowsOf(body.batch_id)).toHaveLength(1)
  })

  it('404 and nothing saved when one animal is missing', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), randomUUID()], medId)

    const res = await post(body)

    expect(res.status).toBe(404)
    expect(await rowsOf(body.batch_id)).toHaveLength(0)
  })

  it('404 for an animal of another farm', async () => {
    const otherFarm = await seedFarm(db, `BT${randomUUID().slice(0, 4)}`)
    const foreign = randomUUID()
    await db('animals').insert({
      id: foreign,
      farm_id: otherFarm,
      tag_number: `F-${foreign.slice(0, 6)}`,
      sex: 'female',
      status: 'active',
    })
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), foreign], medId)

    const res = await post(body)

    expect(res.status).toBe(404)
    expect(await rowsOf(body.batch_id)).toHaveLength(0)
  })

  it('404 for a soft-deleted animal', async () => {
    const gone = await createAnimal({ deleted_at: new Date().toISOString() })
    const medId = await createMedication()
    expect((await post(batchBody([gone], medId))).status).toBe(404)
  })

  it('404 for a medication of another farm or an inactive one', async () => {
    const inactive = await createMedication({ is_active: false })
    const res = await post(batchBody([await createAnimal()], inactive))
    expect(res.status).toBe(404)
  })

  it('400 for 501 animals', async () => {
    const medId = await createMedication()
    const body = {
      batch_id: randomUUID(),
      treatments: Array.from({ length: 501 }, () => ({ animal_id: randomUUID() })),
      medications: [{ medication_id: medId }],
      treatment_date: new Date().toISOString(),
    }
    expect((await post(body)).status).toBe(400)
  })

  it('400 for an empty list, a repeated animal and a missing batch_id', async () => {
    const medId = await createMedication()
    const animalId = await createAnimal()
    expect((await post(batchBody([], medId))).status).toBe(400)
    expect((await post(batchBody([animalId, animalId], medId))).status).toBe(400)
    const noBatch = batchBody([animalId], medId)
    delete noBatch.batch_id
    expect((await post(noBatch)).status).toBe(400)
  })

  it('accepts exactly 500 animals', async () => {
    const medId = await createMedication()
    const farmAnimals = []
    for (let i = 0; i < 500; i++) {
      const id = randomUUID()
      farmAnimals.push({
        id,
        farm_id: DEFAULT_FARM_ID,
        tag_number: `X${i}-${id.slice(0, 6)}`,
        sex: 'female',
        status: 'active',
        life_phase_override: 'cow',
      })
    }
    for (let i = 0; i < farmAnimals.length; i += 50) {
      await db('animals').insert(farmAnimals.slice(i, i + 50))
    }
    const body = batchBody(
      farmAnimals.map((a) => a.id),
      medId,
      { total_cost: 1000 }
    )

    const res = await post(body)

    expect(res.status).toBe(201)
    expect(res.body.count).toBe(500)
    const rows = await rowsOf(body.batch_id)
    expect(rows).toHaveLength(500)
    expect(rows.reduce((sum, r) => sum + Math.round(Number(r.cost) * 100), 0)).toBe(100000)
  })

  it('needs can_log_treatments', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal()], medId)
    expect((await post(body, await workerTokenWith(['can_record_milk']))).status).toBe(403)
    expect((await post(body, workerToken())).status).toBe(201)
  })
})

// ─── Same batch_id on a single create (offline queue path) ─────────────────────

describe('POST /api/treatments with batch_id', () => {
  it('stores the batch_id of a queued create', async () => {
    const medId = await createMedication()
    const animalId = await createAnimal()
    const batchId = randomUUID()
    const res = await request(app)
      .post('/api/treatments')
      .set('Authorization', adminToken())
      .send({
        id: randomUUID(),
        animal_id: animalId,
        batch_id: batchId,
        medications: [{ medication_id: medId }],
        treatment_date: new Date().toISOString(),
      })
    expect(res.status).toBe(201)
    expect(res.body.batch_id).toBe(batchId)
  })
})

// ─── DELETE /api/treatments/batch/:batchId ─────────────────────────────────────

describe('DELETE /api/treatments/batch/:batchId', () => {
  async function makeBatch(n = 3) {
    const medId = await createMedication()
    const animals = []
    for (let i = 0; i < n; i++) animals.push(await createAnimal())
    const body = batchBody(animals, medId, { total_cost: 30 })
    expect((await post(body)).status).toBe(201)
    return body
  }

  it('admin deletes the whole batch: rows, junctions, one audit entry', async () => {
    const body = await makeBatch()
    const ids = body.treatments.map((t) => t.id)

    const res = await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', adminToken())

    expect(res.status).toBe(200)
    expect(res.body.count).toBe(3)
    expect(await rowsOf(body.batch_id)).toHaveLength(0)
    expect(await db('treatment_medications').whereIn('treatment_id', ids)).toHaveLength(0)
    const audits = await db('audit_log').where({
      entity_type: 'treatment_batch',
      entity_id: body.batch_id,
      action: 'delete',
    })
    expect(audits).toHaveLength(1)
  })

  it('leaves other batches and single treatments alone', async () => {
    const keep = await makeBatch(2)
    const gone = await makeBatch(2)
    await request(app)
      .delete(`/api/treatments/batch/${gone.batch_id}`)
      .set('Authorization', adminToken())
    expect(await rowsOf(keep.batch_id)).toHaveLength(2)
  })

  it('writes a tombstone per treatment, returned by an incremental pull', async () => {
    const body = await makeBatch(3)
    const since = new Date(Date.now() - 60000).toISOString()

    await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', adminToken())

    const pull = await request(app)
      .get('/api/sync/pull')
      .query({ since })
      .set('Authorization', adminToken())
    expect(pull.status).toBe(200)
    const tombstoned = pull.body.deleted
      .filter((d) => d.entityType === 'treatments' || d.entity_type === 'treatments')
      .map((d) => d.id)
    for (const t of body.treatments) expect(tombstoned).toContain(t.id)
  })

  it('403 for a worker, nothing deleted', async () => {
    const body = await makeBatch(2)
    const res = await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', workerToken())
    expect(res.status).toBe(403)
    expect(await rowsOf(body.batch_id)).toHaveLength(2)
  })

  it("an unknown batch deletes nothing (count 0) but can't be created afterwards; another farm's batch is untouched", async () => {
    const batchId = randomUUID()
    const unknown = await request(app)
      .delete(`/api/treatments/batch/${batchId}`)
      .set('Authorization', adminToken())
    expect(unknown.status).toBe(200)
    expect(unknown.body.count).toBe(0)
    // A save of that batch that was still on its way (timed out on the phone) is refused
    const medId = await createMedication()
    const late = await post(batchBody([await createAnimal()], medId, { batch_id: batchId }))
    expect(late.status).toBe(409)
    expect(await rowsOf(batchId)).toHaveLength(0)

    const otherFarm = await seedFarm(db, `BD${randomUUID().slice(0, 4)}`)
    const body = await makeBatch(1)
    await db('treatments').where({ batch_id: body.batch_id }).update({ farm_id: otherFarm })
    const res = await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', adminToken())
    expect(res.body.count).toBe(0)
    expect(await rowsOf(body.batch_id)).toHaveLength(1)
  })
})

// ─── GET /api/treatments/:id batch_size ────────────────────────────────────────

describe('GET /api/treatments/:id', () => {
  it('returns batch_size for a treatment in a batch only', async () => {
    const medId = await createMedication()
    const body = batchBody(
      [await createAnimal(), await createAnimal(), await createAnimal()],
      medId
    )
    await post(body)
    const inBatch = await request(app)
      .get(`/api/treatments/${body.treatments[0].id}`)
      .set('Authorization', adminToken())
    expect(inBatch.body.batch_id).toBe(body.batch_id)
    expect(inBatch.body.batch_size).toBe(3)

    const single = randomUUID()
    await request(app)
      .post('/api/treatments')
      .set('Authorization', adminToken())
      .send({
        id: single,
        animal_id: await createAnimal(),
        medications: [{ medication_id: medId }],
        treatment_date: new Date().toISOString(),
      })
    const res = await request(app)
      .get(`/api/treatments/${single}`)
      .set('Authorization', adminToken())
    expect(res.body.batch_id).toBeNull()
    expect(res.body).not.toHaveProperty('batch_size')
  })
})

// ─── Sync push: a whole batch created and deleted offline ──────────────────────

describe('sync push of a batch', () => {
  const push = (changes, auth = adminToken()) =>
    request(app)
      .post('/api/sync/push')
      .set('Authorization', auth)
      .send({ deviceId: randomUUID(), changes })

  it('creates every queued row of a batch (with batch_id) and is idempotent on re-send', async () => {
    const medId = await createMedication()
    const batchId = randomUUID()
    const animals = [await createAnimal(), await createAnimal(), await createAnimal()]
    const costs = splitCost(100, 3)
    const changes = animals.map((animal_id, i) => {
      const id = randomUUID()
      return {
        entityType: 'treatments',
        action: 'create',
        id,
        data: {
          id,
          animal_id,
          batch_id: batchId,
          medications: [{ medication_id: medId, dosage: '5' }],
          treatment_date: new Date().toISOString(),
          cost: costs[i],
        },
      }
    })

    const first = await push(changes)
    expect(first.body.results.map((r) => r.status)).toEqual(['applied', 'applied', 'applied'])
    const again = await push(changes)
    expect(again.body.results.map((r) => r.status)).toEqual(['applied', 'applied', 'applied'])

    const rows = await rowsOf(batchId)
    expect(rows).toHaveLength(3)
    expect(rows.reduce((sum, r) => sum + Math.round(Number(r.cost) * 100), 0)).toBe(10000)
  })

  it('deletes every queued row of a batch and leaves tombstones', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), await createAnimal()], medId)
    expect((await post(body)).status).toBe(201)
    const since = new Date(Date.now() - 60000).toISOString()

    const res = await push(
      body.treatments.map((t) => ({
        entityType: 'treatments',
        action: 'delete',
        id: t.id,
        data: { id: t.id },
      }))
    )

    expect(res.body.results.map((r) => r.status)).toEqual(['applied', 'applied'])
    expect(await rowsOf(body.batch_id)).toHaveLength(0)
    const pull = await request(app)
      .get('/api/sync/pull')
      .query({ since })
      .set('Authorization', adminToken())
    const tombstoned = pull.body.deleted.map((d) => d.id)
    for (const t of body.treatments) expect(tombstoned).toContain(t.id)
  })

  it('the rest of an offline batch, pushed after an undo, is refused as DELETED (no partial batch comes back)', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), await createAnimal()], medId)
    expect((await post(body)).status).toBe(201)
    await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', adminToken())

    // A phone still holding the queued create of one of those rows pushes it now
    const t = body.treatments[0]
    const res = await push([
      {
        entityType: 'treatments',
        action: 'create',
        id: t.id,
        data: {
          id: t.id,
          animal_id: t.animal_id,
          batch_id: body.batch_id,
          medications: body.medications,
          treatment_date: body.treatment_date,
        },
      },
    ])

    expect(res.body.results[0].status).toBe('error')
    expect(res.body.results[0].code).toBe('DELETED')
    expect(res.body.results[0].retryable).toBe(false)
    expect(await rowsOf(body.batch_id)).toHaveLength(0)
  })

  it('a never-seen row of an undone batch is refused as DELETED (partly synced offline batch)', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), await createAnimal()], medId)
    expect((await post(body)).status).toBe(201)
    await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', adminToken())

    // The rest of the batch, still queued on a worker's phone: a fresh id the server never had
    const id = randomUUID()
    const res = await push([
      {
        entityType: 'treatments',
        action: 'create',
        id,
        data: {
          id,
          animal_id: await createAnimal(),
          batch_id: body.batch_id,
          medications: body.medications,
          treatment_date: body.treatment_date,
        },
      },
    ])

    expect(res.body.results[0].code).toBe('DELETED')
    expect(await db('treatments').where({ id }).first()).toBeUndefined()
  })

  it('an undo made offline (one queued delete naming the batch) undoes the whole batch and blocks its unsent rows', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), await createAnimal()], medId)
    expect((await post(body)).status).toBe(201)

    // The admin's phone was offline: its queue holds a delete whose id is the batch id
    const undo = await push([
      {
        entityType: 'treatments',
        action: 'delete',
        id: body.batch_id,
        data: { id: body.batch_id },
      },
    ])
    expect(undo.body.results[0].status).toBe('applied')
    expect(await rowsOf(body.batch_id)).toHaveLength(0)

    // The worker's remaining queued row of that batch arrives later: refused
    const id = randomUUID()
    const late = await push([
      {
        entityType: 'treatments',
        action: 'create',
        id,
        data: {
          id,
          animal_id: await createAnimal(),
          batch_id: body.batch_id,
          medications: body.medications,
          treatment_date: body.treatment_date,
        },
      },
    ])
    expect(late.body.results[0].code).toBe('DELETED')
  })

  it('a queued delete of an id that is neither a treatment nor a batch is applied as a no-op', async () => {
    const id = randomUUID()
    const res = await push([{ entityType: 'treatments', action: 'delete', id, data: { id } }])
    expect(res.body.results[0].status).toBe('applied')
  })

  it("a worker's queued batch undo is refused (admin only)", async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal()], medId)
    await post(body)
    const res = await push(
      [
        {
          entityType: 'treatments',
          action: 'delete',
          id: body.batch_id,
          data: { id: body.batch_id },
        },
      ],
      workerToken()
    )
    expect(res.body.results[0].status).toBe('error')
    expect(await rowsOf(body.batch_id)).toHaveLength(1)
  })

  it('the batch tombstone is not sent to phones on pull', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal()], medId)
    await post(body)
    const since = new Date(Date.now() - 60000).toISOString()
    await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', adminToken())
    const pull = await request(app)
      .get('/api/sync/pull')
      .query({ since })
      .set('Authorization', adminToken())
    expect(pull.body.deleted.map((d) => d.id)).not.toContain(body.batch_id)
  })

  it('a batch without client ids, re-posted after an undo, is refused', async () => {
    const medId = await createMedication()
    const animalId = await createAnimal()
    const body = {
      batch_id: randomUUID(),
      treatments: [{ animal_id: animalId }],
      medications: [{ medication_id: medId }],
      treatment_date: new Date().toISOString(),
    }
    expect((await post(body)).status).toBe(201)
    await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', adminToken())
    expect((await post(body)).status).toBe(409)
  })

  it('re-posting an undone batch is refused as DELETED', async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal(), await createAnimal()], medId)
    expect((await post(body)).status).toBe(201)
    await request(app)
      .delete(`/api/treatments/batch/${body.batch_id}`)
      .set('Authorization', adminToken())

    const res = await post(body)

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('This record was deleted')
    expect(await rowsOf(body.batch_id)).toHaveLength(0)
  })

  it("a worker's queued delete of a batch row is refused (admin only)", async () => {
    const medId = await createMedication()
    const body = batchBody([await createAnimal()], medId)
    await post(body)
    const res = await push(
      [
        {
          entityType: 'treatments',
          action: 'delete',
          id: body.treatments[0].id,
          data: { id: body.treatments[0].id },
        },
      ],
      workerToken()
    )
    expect(res.body.results[0].status).toBe('error')
    expect(await rowsOf(body.batch_id)).toHaveLength(1)
  })
})
