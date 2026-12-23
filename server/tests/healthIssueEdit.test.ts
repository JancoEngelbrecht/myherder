// Phase 28: a health issue can be edited (admin or whoever reported it), and
// deleting an issue takes its treatments with it. Checked through REST and sync push.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken, workerTokenWith, workerIdFor } = require('./helpers/tokens')

const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ISSUES = ['can_log_issues']

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  await workerTokenWith(ISSUES) // creates the worker row (reported_by FK)
  await workerTokenWith([...ISSUES, 'can_log_treatments'])
})

afterAll(() => db.destroy())

// ─── Factories ─────────────────────────────────────────────────────────────────

async function createAnimal() {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `HE-${id.slice(0, 6)}`,
    sex: 'female',
    status: 'active',
    life_phase_override: 'cow',
  })
  return id
}

async function createIssue(animalId, overrides = {}) {
  const id = randomUUID()
  const now = '2026-11-01T08:00:00.000Z'
  await db('health_issues').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    reported_by: ADMIN_ID,
    issue_types: JSON.stringify(['mastitis']),
    severity: 'medium',
    affected_teats: null,
    description: null,
    observed_at: now,
    status: 'open',
    created_at: now,
    updated_at: now,
    ...overrides,
  })
  return id
}

async function createMedication() {
  const id = randomUUID()
  const now = new Date().toISOString()
  await db('medications').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    name: `HeMed-${id.slice(0, 6)}`,
    withdrawal_milk_hours: 0,
    withdrawal_meat_days: 0,
    is_active: true,
    created_at: now,
    updated_at: now,
  })
  return id
}

async function addTreatment(animalId, issueId) {
  const res = await request(app)
    .post('/api/treatments')
    .set('Authorization', adminToken())
    .send({
      animal_id: animalId,
      health_issue_id: issueId,
      medications: [{ medication_id: await createMedication(), dosage: '5ml' }],
      treatment_date: '2026-11-02T10:00:00.000Z',
    })
  expect(res.status).toBe(201)
  return res.body.id
}

const patch = (id, body, token = adminToken()) =>
  request(app).patch(`/api/health-issues/${id}`).set('Authorization', token).send(body)

const push = (changes, token = adminToken()) =>
  request(app).post('/api/sync/push').set('Authorization', token).send({
    deviceId: randomUUID(),
    changes,
  })

// ─── Edit ──────────────────────────────────────────────────────────────────────

describe('PATCH /api/health-issues/:id (edit)', () => {
  it('admin edits any issue; arrays round-trip', async () => {
    const issueId = await createIssue(await createAnimal(), { reported_by: workerIdFor(ISSUES) })
    const res = await patch(issueId, {
      issue_types: ['mastitis', 'lameness'],
      severity: 'high',
      affected_teats: ['front_left', 'rear_right'],
      description: 'Swollen',
      observed_at: '2026-10-31T06:00:00.000Z',
    })
    expect(res.status).toBe(200)
    expect(res.body.issue_types).toEqual(['mastitis', 'lameness'])
    expect(res.body.affected_teats).toEqual(['front_left', 'rear_right'])
    expect(res.body.severity).toBe('high')
    expect(res.body.description).toBe('Swollen')
    const row = await db('health_issues').where({ id: issueId }).first()
    expect(JSON.parse(row.issue_types)).toEqual(['mastitis', 'lameness'])
  })

  it('the worker who reported it can edit it', async () => {
    const token = await workerTokenWith(ISSUES)
    const issueId = await createIssue(await createAnimal(), { reported_by: workerIdFor(ISSUES) })
    const res = await patch(issueId, { severity: 'low' }, token)
    expect(res.status).toBe(200)
    expect(res.body.severity).toBe('low')
  })

  it("another worker can't edit the fields, but can still change the status", async () => {
    const token = await workerTokenWith(ISSUES)
    const issueId = await createIssue(await createAnimal()) // reported by admin
    expect((await patch(issueId, { severity: 'high' }, token)).status).toBe(403)
    const res = await patch(issueId, { status: 'treating' }, token)
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('treating')
  })

  it('the animal is locked (400 ANIMAL_LOCKED)', async () => {
    const issueId = await createIssue(await createAnimal())
    const res = await patch(issueId, { animal_id: await createAnimal() })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('ANIMAL_LOCKED')
  })

  it('needs at least one issue type, and a valid severity', async () => {
    const issueId = await createIssue(await createAnimal())
    expect((await patch(issueId, { issue_types: [] })).status).toBe(400)
    expect((await patch(issueId, { severity: 'extreme' })).status).toBe(400)
  })

  it('a full cached record with unchanged fields is accepted', async () => {
    const animalId = await createAnimal()
    const issueId = await createIssue(animalId)
    const current = (
      await request(app).get(`/api/health-issues/${issueId}`).set('Authorization', adminToken())
    ).body
    const res = await patch(issueId, { ...current, severity: 'low' })
    expect(res.status).toBe(200)
    expect(res.body.severity).toBe('low')
  })

  it('writes an update audit row with old and new values', async () => {
    const issueId = await createIssue(await createAnimal())
    await patch(issueId, { severity: 'high' })
    const row = await db('audit_log')
      .where({ entity_id: issueId, action: 'update' })
      .orderBy('created_at', 'desc')
      .first()
    expect(row).toBeDefined()
    expect(JSON.parse(row.old_values)).toEqual({ severity: 'medium' })
    expect(JSON.parse(row.new_values)).toEqual({ severity: 'high' })
  })

  it('sync push applies an edit, and a stale one becomes a conflict', async () => {
    const issueId = await createIssue(await createAnimal())
    const ok = await push([
      {
        entityType: 'healthIssues',
        action: 'update',
        id: issueId,
        data: { description: 'From the device' },
        baseUpdatedAt: '2026-11-01T08:00:00.000Z',
      },
    ])
    expect(ok.body.results[0].status).toBe('applied')
    expect((await db('health_issues').where({ id: issueId }).first()).description).toBe(
      'From the device'
    )

    const stale = await push([
      {
        entityType: 'healthIssues',
        action: 'update',
        id: issueId,
        data: { description: 'Old device copy' },
        baseUpdatedAt: '2026-11-01T08:00:00.000Z',
      },
    ])
    expect(stale.body.results[0].status).toBe('conflict')
    expect((await db('health_issues').where({ id: issueId }).first()).description).toBe(
      'From the device'
    )
  })
})

// ─── Delete takes the treatments ───────────────────────────────────────────────

describe('DELETE /api/health-issues/:id with treatments', () => {
  it('GET /:id says how many treatments are linked', async () => {
    const animalId = await createAnimal()
    const issueId = await createIssue(animalId)
    await addTreatment(animalId, issueId)
    await addTreatment(animalId, issueId)
    const res = await request(app)
      .get(`/api/health-issues/${issueId}`)
      .set('Authorization', adminToken())
    expect(res.body.treatment_count).toBe(2)
  })

  it("a worker who may not see treatments doesn't get the count", async () => {
    const issueId = await createIssue(await createAnimal())
    const res = await request(app)
      .get(`/api/health-issues/${issueId}`)
      .set('Authorization', await workerTokenWith(ISSUES))
    expect(res.status).toBe(200)
    expect(res.body).not.toHaveProperty('treatment_count')
  })

  it('removes the issue, its treatments and their medicines, with tombstones', async () => {
    const animalId = await createAnimal()
    const issueId = await createIssue(animalId)
    const t1 = await addTreatment(animalId, issueId)
    const t2 = await addTreatment(animalId, issueId)
    const since = new Date(Date.now() - 1000).toISOString()

    const res = await request(app)
      .delete(`/api/health-issues/${issueId}`)
      .set('Authorization', adminToken())
    expect(res.status).toBe(200)

    expect(await db('health_issues').where({ id: issueId }).first()).toBeUndefined()
    expect(await db('treatments').whereIn('id', [t1, t2])).toHaveLength(0)
    expect(await db('treatment_medications').whereIn('treatment_id', [t1, t2])).toHaveLength(0)

    const pull = await request(app)
      .get('/api/sync/pull')
      .query({ since })
      .set('Authorization', adminToken())
    expect(pull.body.deleted).toEqual(
      expect.arrayContaining([
        { entityType: 'healthIssues', id: issueId },
        { entityType: 'treatments', id: t1 },
        { entityType: 'treatments', id: t2 },
      ])
    )

    const audit = await db('audit_log').where({ entity_id: issueId, action: 'delete' }).first()
    expect(JSON.parse(audit.old_values)._deleted_treatments.sort()).toEqual([t1, t2].sort())
  })

  it('a delete through sync push does the same', async () => {
    const animalId = await createAnimal()
    const issueId = await createIssue(animalId)
    const t1 = await addTreatment(animalId, issueId)
    const res = await push([{ entityType: 'healthIssues', action: 'delete', id: issueId }])
    expect(res.body.results[0].status).toBe('applied')
    expect(await db('health_issues').where({ id: issueId }).first()).toBeUndefined()
    expect(await db('treatments').where({ id: t1 }).first()).toBeUndefined()
  })
})
