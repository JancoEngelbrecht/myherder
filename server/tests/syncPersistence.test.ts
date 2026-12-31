// Regression suite for Phase 19.5 (plans/unified-write-path.md).
// Every capturable value must persist identically whether it arrives via REST
// or via /api/sync/push, using the payload shapes the client stores really send.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const {
  ADMIN_ID,
  WORKER_ID,
  DEFAULT_FARM_ID,
  seedUsers,
  seedFarm,
  seedFarmUser,
  tokenForFarm,
} = require('./helpers/setup')
const { adminToken, workerToken, workerTokenWith } = require('./helpers/tokens')

const deviceId = randomUUID()
let cowId // female, healthy
let bullId // male
let medId // 72h milk / 7d meat withdrawal
let otherFarmAnimalId

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()
const today = () => iso().slice(0, 10)

async function insertAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `SP-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    created_at: iso(),
    updated_at: iso(),
    ...overrides,
  })
  return id
}

function push(changes, token = workerToken()) {
  return request(app).post('/api/sync/push').set('Authorization', token).send({ deviceId, changes })
}

function change(entityType, action, data, extra = {}) {
  const id = data?.id || randomUUID()
  return { entityType, action, id, data: { ...data, id }, updatedAt: iso(), ...extra }
}

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  cowId = await insertAnimal({ life_phase_override: 'cow' }) // calved, so milked
  bullId = await insertAnimal({ sex: 'male' })
  medId = randomUUID()
  await db('medications').insert({
    id: medId,
    farm_id: DEFAULT_FARM_ID,
    name: 'Sync Test Med',
    withdrawal_milk_hours: 72,
    withdrawal_meat_days: 7,
    is_active: true,
    created_at: iso(),
    updated_at: iso(),
  })
  const otherFarm = await seedFarm(db, 'SPOTHER')
  otherFarmAnimalId = randomUUID()
  await db('animals').insert({
    id: otherFarmAnimalId,
    farm_id: otherFarm,
    tag_number: 'OTHER-1',
    sex: 'female',
    status: 'active',
    created_at: iso(),
    updated_at: iso(),
  })
})

afterAll(() => db.destroy())

// ── Treatments ──────────────────────────────────────────────────

describe('sync: treatments', () => {
  it('saves an offline treatment with medication links and withdrawal dates', async () => {
    const c = change('treatments', 'create', {
      animal_id: cowId,
      medications: [{ medication_id: medId, dosage: '10ml' }],
      treatment_date: iso(),
      cost: 50,
      notes: 'offline',
      created_at: iso(),
      updated_at: iso(),
    })
    const res = await push([c])
    expect(res.body.results[0].status).toBe('applied')

    const row = await db('treatments').where({ id: c.id }).first()
    expect(row.medication_id).toBe(medId)
    expect(row.administered_by).toBe(WORKER_ID)
    expect(row.withdrawal_end_milk).toBeTruthy()
    expect(row.withdrawal_end_meat).toBeTruthy()
    const links = await db('treatment_medications').where({ treatment_id: c.id })
    expect(links).toHaveLength(1)
    expect(links[0].dosage).toBe('10ml')
  })

  it('removes medication links and leaves a tombstone when deleted via sync', async () => {
    const c = change('treatments', 'create', {
      animal_id: cowId,
      medications: [{ medication_id: medId }],
      treatment_date: iso(),
    })
    await push([c], adminToken())
    const since = iso(-1000)
    const del = await push([change('treatments', 'delete', { id: c.id })], adminToken())
    expect(del.body.results[0].status).toBe('applied')
    expect(await db('treatment_medications').where({ treatment_id: c.id })).toHaveLength(0)

    const pull = await request(app)
      .get('/api/sync/pull')
      .query({ since })
      .set('Authorization', adminToken())
    expect(pull.body.deleted).toContainEqual({ entityType: 'treatments', id: c.id })
  })

  it('is idempotent on REST create when the client supplies an id', async () => {
    const id = randomUUID()
    const body = {
      id,
      animal_id: cowId,
      medications: [{ medication_id: medId }],
      treatment_date: iso(),
    }
    const first = await request(app)
      .post('/api/treatments')
      .set('Authorization', workerToken())
      .send(body)
    const second = await request(app)
      .post('/api/treatments')
      .set('Authorization', workerToken())
      .send(body)
    expect(first.status).toBe(201)
    expect(second.status).toBeLessThan(300)
    expect(second.body.id).toBe(id)
    const sync = await push([change('treatments', 'create', body)])
    expect(sync.body.results[0].status).toBe('applied')
    expect(await db('treatments').where({ id })).toHaveLength(1)
  })
})

// ── Health issues ───────────────────────────────────────────────

describe('sync: health issues', () => {
  it('saves an offline health issue whose issue_types/affected_teats are arrays', async () => {
    const c = change('healthIssues', 'create', {
      animal_id: cowId,
      issue_types: ['mastitis'],
      affected_teats: ['front_left'],
      severity: 'high',
      observed_at: iso(),
      status: 'open',
    })
    const res = await push([c])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('health_issues').where({ id: c.id }).first()
    expect(JSON.parse(row.issue_types)).toEqual(['mastitis'])
    // A JSON column: SQLite gives text, mysql2 >= 3.27 gives MariaDB JSON already parsed
    const teats =
      typeof row.affected_teats === 'string' ? JSON.parse(row.affected_teats) : row.affected_teats
    expect(teats).toEqual(['front_left'])
    expect(row.reported_by).toBe(WORKER_ID)
  })

  it('sets resolved_at when resolved offline, even if the cached row holds parsed arrays', async () => {
    const created = await request(app)
      .post('/api/health-issues')
      .set('Authorization', workerToken())
      .send({ animal_id: cowId, issue_types: ['lameness'], observed_at: iso() })
    const cached = created.body // REST shape: arrays + joined names
    const res = await push([
      change(
        'healthIssues',
        'update',
        { ...cached, status: 'resolved' },
        { baseUpdatedAt: cached.updated_at }
      ),
    ])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('health_issues').where({ id: cached.id }).first()
    expect(row.status).toBe('resolved')
    expect(row.resolved_at).toBeTruthy()
  })

  it('returns the same JSON shape from pull as from REST', async () => {
    await request(app)
      .post('/api/health-issues')
      .set('Authorization', adminToken())
      .send({ animal_id: cowId, issue_types: ['mastitis'], observed_at: iso() })
    const pull = await request(app).get('/api/sync/pull?full=1').set('Authorization', adminToken())
    for (const issue of pull.body.healthIssues) {
      expect(Array.isArray(issue.issue_types)).toBe(true)
    }
  })
})

// ── Breeding events ─────────────────────────────────────────────

describe('sync: breeding events', () => {
  it('computes expected dates and stores heat_signs for an offline insemination', async () => {
    const c = change('breedingEvents', 'create', {
      animal_id: cowId,
      event_type: 'ai_insemination',
      event_date: today(),
      heat_signs: ['mounting', 'mucus'],
    })
    const res = await push([c])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('breeding_events').where({ id: c.id }).first()
    expect(row.expected_calving).toBeTruthy()
    expect(row.expected_preg_check).toBeTruthy()
    expect(JSON.parse(row.heat_signs)).toEqual(['mounting', 'mucus'])
    expect(row.recorded_by).toBe(WORKER_ID)
  })

  it('applies the animal status transition for an offline positive preg check', async () => {
    const id = await insertAnimal()
    const res = await push([
      change('breedingEvents', 'create', {
        animal_id: id,
        event_type: 'preg_check_positive',
        event_date: today(),
      }),
    ])
    expect(res.body.results[0].status).toBe('applied')
    expect((await db('animals').where({ id }).first()).status).toBe('pregnant')
  })

  it('makes a heifer a cow for an offline calving', async () => {
    const id = await insertAnimal({ dob: '2024-01-01', status: 'pregnant' })
    const res = await push([
      change('breedingEvents', 'create', {
        animal_id: id,
        event_type: 'calving',
        event_date: today(),
      }),
    ])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('animals').where({ id }).first()
    expect(row.life_phase_override).toBe('cow')
    expect(row.status).toBe('active')
  })

  it('refuses a breeding event for a male animal', async () => {
    const res = await push([
      change('breedingEvents', 'create', {
        animal_id: bullId,
        event_type: 'heat_observed',
        event_date: today(),
      }),
    ])
    expect(res.body.results[0].status).toBe('error')
  })

  it('lets a worker dismiss offline but not edit other fields', async () => {
    const c = change('breedingEvents', 'create', {
      animal_id: cowId,
      event_type: 'heat_observed',
      event_date: today(),
    })
    await push([c])
    const dismiss = await push([
      change('breedingEvents', 'update', { id: c.id, dismissed_at: iso(), dismiss_reason: 'ok' }),
    ])
    expect(dismiss.body.results[0].status).toBe('applied')
    expect((await db('breeding_events').where({ id: c.id }).first()).dismissed_by).toBe(WORKER_ID)

    const edit = await push([change('breedingEvents', 'update', { id: c.id, notes: 'changed' })])
    expect(edit.body.results[0].status).toBe('error')
  })
})

// ── Milk records ────────────────────────────────────────────────

describe('sync: milk records', () => {
  it('auto-discards offline milk from an animal on withdrawal', async () => {
    const id = await insertAnimal({ life_phase_override: 'cow' })
    await request(app)
      .post('/api/treatments')
      .set('Authorization', adminToken())
      .send({ animal_id: id, medications: [{ medication_id: medId }], treatment_date: iso() })
    const c = change('milkRecords', 'create', {
      animal_id: id,
      session: 'morning',
      recording_date: today(),
      session_time: '06:00',
      litres: 12,
      milk_discarded: false,
    })
    const res = await push([c])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('milk_records').where({ id: c.id }).first()
    expect(Boolean(row.milk_discarded)).toBe(true)
    expect(row.discard_reason).toMatch(/withdrawal/i)
  })

  it('refuses milk for a male animal', async () => {
    const res = await push([
      change('milkRecords', 'create', {
        animal_id: bullId,
        session: 'morning',
        recording_date: today(),
        litres: 5,
      }),
    ])
    expect(res.body.results[0].status).toBe('error')
  })

  it('keeps an offline edit made after an offline create (same batch)', async () => {
    const id = randomUUID()
    const base = {
      id,
      animal_id: cowId,
      session: 'evening',
      recording_date: '2026-12-01',
      session_time: '17:00',
      milk_discarded: false,
    }
    const res = await push([
      {
        entityType: 'milkRecords',
        action: 'create',
        id,
        data: { ...base, litres: 10 },
        updatedAt: iso(-3 * 3600e3),
      },
      {
        entityType: 'milkRecords',
        action: 'update',
        id,
        data: { litres: 25 },
        updatedAt: iso(-2.9 * 3600e3),
      },
    ])
    expect(res.body.results.map((r) => r.status)).toEqual(['applied', 'applied'])
    expect(Number((await db('milk_records').where({ id }).first()).litres)).toBe(25)
  })

  it('reports a clash and keeps the server value when someone else edited since the phone last synced', async () => {
    const created = await request(app)
      .post('/api/milk-records')
      .set('Authorization', workerToken())
      .send({ animal_id: cowId, session: 'afternoon', recording_date: '2026-11-30', litres: 8 })
    const phoneBase = created.body.updated_at
    // Admin edits later on the server (force a later timestamp)
    await db('milk_records')
      .where({ id: created.body.id })
      .update({ litres: 9, updated_at: iso(5000) })
    const res = await push([
      change(
        'milkRecords',
        'update',
        { id: created.body.id, litres: 20 },
        { baseUpdatedAt: phoneBase }
      ),
    ])
    expect(res.body.results[0].status).toBe('conflict')
    expect(Number(res.body.results[0].serverData.litres)).toBe(9)
    expect(Number((await db('milk_records').where({ id: created.body.id }).first()).litres)).toBe(9)
  })

  it('REST returns the friendly duplicate message for the same cow/session/day at another time', async () => {
    const body = { animal_id: cowId, session: 'morning', recording_date: '2026-11-29', litres: 7 }
    await request(app)
      .post('/api/milk-records')
      .set('Authorization', workerToken())
      .send({ ...body, session_time: '06:00' })
    const dup = await request(app)
      .post('/api/milk-records')
      .set('Authorization', adminToken())
      .send({ ...body, session_time: '06:05' })
    expect(dup.status).toBe(409)
    expect(dup.body.recorded_by_name).toBe('Test Worker')
  })
})

// ── Animals ─────────────────────────────────────────────────────

describe('sync: animals', () => {
  it('keeps is_external and purpose on an offline create', async () => {
    const c = change('animals', 'create', {
      tag_number: `EXT-${randomUUID().slice(0, 6)}`,
      sex: 'male',
      status: 'active',
      is_external: true,
      purpose: 'ai_semen_donor',
    })
    const res = await push([c])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('animals').where({ id: c.id }).first()
    expect(Boolean(row.is_external)).toBe(true)
    expect(row.purpose).toBe('ai_semen_donor')
    expect(row.created_by).toBe(WORKER_ID)
  })

  it('refuses an animal delete from a worker (REST is admin-only)', async () => {
    const id = await insertAnimal()
    const res = await push([change('animals', 'delete', { id })])
    expect(res.body.results[0].status).toBe('error')
    expect((await db('animals').where({ id }).first()).deleted_at).toBeNull()
  })

  it('renames the tag when an admin deletes via sync, and the tombstone reaches other phones', async () => {
    const id = await insertAnimal({ tag_number: 'FREE-ME' })
    const since = iso(-1000)
    const res = await push([change('animals', 'delete', { id })], adminToken())
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('animals').where({ id }).first()
    expect(row.deleted_at).toBeTruthy()
    expect(row.tag_number).toMatch(/^FREE-ME__del_/)

    const pull = await request(app)
      .get('/api/sync/pull')
      .query({ since })
      .set('Authorization', adminToken())
    expect(pull.body.deleted).toContainEqual({ entityType: 'animals', id })
    expect(pull.body.deleted.some((d) => d.entityType === 'cows')).toBe(false)
    expect(pull.body.cows).toBeUndefined()
  })
})

// ── Permission parity & tenant integrity ────────────────────────

describe('sync: permission parity', () => {
  it('lets a worker delete their own milk record (REST: owner or admin)', async () => {
    const c = change('milkRecords', 'create', {
      animal_id: cowId,
      session: 'morning',
      recording_date: '2026-11-01',
      litres: 5,
    })
    await push([c])
    const res = await push([change('milkRecords', 'delete', { id: c.id })])
    expect(res.body.results[0].status).toBe('applied')
    expect(await db('milk_records').where({ id: c.id }).first()).toBeUndefined()
  })

  it('refuses records pointing at another farm’s animal', async () => {
    const res = await push([
      change('healthIssues', 'create', {
        animal_id: otherFarmAnimalId,
        issue_types: ['mastitis'],
        observed_at: iso(),
      }),
    ])
    expect(res.body.results[0].status).toBe('error')
  })

  it('allows medication writes for can_manage_medications (matches REST) and deactivates on delete', async () => {
    const token = await workerTokenWith(['can_manage_medications', 'can_log_treatments'])
    const c = change('medications', 'create', {
      name: `Med ${randomUUID().slice(0, 6)}`,
      withdrawal_milk_hours: 0,
      withdrawal_meat_days: 0,
    })
    expect((await push([c], token)).body.results[0].status).toBe('applied')
    expect(
      (await push([change('medications', 'delete', { id: c.id })], token)).body.results[0].status
    ).toBe('applied')
    const row = await db('medications').where({ id: c.id }).first()
    expect(row).toBeTruthy()
    expect(Boolean(row.is_active)).toBe(false)
  })

  it('keeps an issue type code immutable via sync', async () => {
    const c = change('issueTypes', 'create', { name: 'Pink Eye Sync', emoji: '👁' })
    await push([c], adminToken())
    await push(
      [change('issueTypes', 'update', { id: c.id, code: 'hacked', name: 'Pink Eye 2' })],
      adminToken()
    )
    const row = await db('issue_type_definitions').where({ id: c.id }).first()
    expect(row.code).toBe('pink_eye_sync')
    expect(row.name).toBe('Pink Eye 2')
  })

  it('writes an audit log entry for sync writes', async () => {
    const c = change('milkRecords', 'create', {
      animal_id: cowId,
      session: 'morning',
      recording_date: '2026-10-01',
      litres: 4,
    })
    await push([c])
    const audit = await db('audit_log').where({ entity_id: c.id }).first()
    expect(audit).toBeTruthy()
    expect(audit.user_id).toBe(WORKER_ID)
  })
})

// ── Edge cases ──────────────────────────────────────────────────

describe('sync: edge cases', () => {
  it('treats a phone away longer than tombstone retention as a full pull', async () => {
    const res = await request(app)
      .get('/api/sync/pull')
      .query({ since: iso(-200 * 86400e3) })
      .set('Authorization', adminToken())
    expect(res.body.fullPull).toBe(true)
    expect(res.body.deleted).toEqual([])
  })

  it('applies a legacy full-record animal update carrying 0/1 booleans and joined fields', async () => {
    const id = await insertAnimal({ is_external: 0 })
    const cached = await db('animals').where({ id }).first()
    const res = await push([
      change('animals', 'update', {
        ...cached,
        name: 'Renamed offline',
        breed_type_name: 'joined field from GET',
        sire_name: null,
      }),
    ])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('animals').where({ id }).first()
    expect(row.name).toBe('Renamed offline')
    expect(row.sex).toBe('female')
  })

  it('rolls back only the failing change in a batch (savepoint)', async () => {
    const good = change('milkRecords', 'create', {
      animal_id: cowId,
      session: 'afternoon',
      recording_date: '2026-09-01',
      litres: 3,
    })
    const bad = change('treatments', 'create', {
      animal_id: cowId,
      medications: [{ medication_id: medId }, { medication_id: randomUUID() }],
      treatment_date: iso(),
    })
    const res = await push([good, bad])
    expect(res.body.results.map((r) => r.status)).toEqual(['applied', 'error'])
    expect(res.body.results[1].retryable).toBe(false)
    expect(await db('milk_records').where({ id: good.id }).first()).toBeTruthy()
    expect(await db('treatments').where({ id: bad.id }).first()).toBeUndefined()
    expect(await db('treatment_medications').where({ treatment_id: bad.id })).toHaveLength(0)
  })
})

// Keep referenced helpers used (second farm user helpers are part of setup API)
void ADMIN_ID
void seedFarmUser
void tokenForFarm
