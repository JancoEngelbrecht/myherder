// Phase 20E Slice 2: script that fixes breeding times saved +2h by the old form
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, ADMIN_ID, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')
const {
  planFixes,
  applyFixes,
  computeShiftMinutes,
  digestOf,
} = require('../scripts/fixBreedingEventTz')

const DEPLOYED_AT = '2026-12-16T08:00:00.000Z'
const H = 3600_000

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

// Every test starts from no breeding rows / audits, so planFixes sees only its own
beforeEach(async () => {
  await db('audit_log').del()
  await db('breeding_events').del()
})

async function createAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `TZ-${id.slice(0, 6)}`,
    sex: 'female',
    status: 'active',
    ...overrides,
  })
  return id
}

const iso = (ms: number) => new Date(ms).toISOString()

/**
 * A breeding row plus its audit trail. `saves` lists each save's stored
 * event_date (ms) and when it was audited; the row ends at the last one.
 */
async function seedRow({
  eventType = 'heat_observed',
  saves,
  extra = {},
  auditExtra = [] as Record<string, unknown>[],
}: {
  eventType?: string
  saves: { at: string; value: number }[]
  extra?: Record<string, unknown>
  auditExtra?: Record<string, unknown>[]
}) {
  const animalId = await createAnimal()
  const id = randomUUID()
  const last = saves[saves.length - 1]
  await db('breeding_events').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    event_type: eventType,
    event_date: iso(last.value),
    recorded_by: ADMIN_ID,
    created_at: saves[0].at,
    updated_at: last.at,
    ...extra,
  })
  for (let i = 0; i < saves.length; i++) {
    await db('audit_log').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      user_id: ADMIN_ID,
      action: i === 0 ? 'create' : 'update',
      entity_type: 'breeding_event',
      entity_id: id,
      old_values: i === 0 ? null : JSON.stringify({ event_date: iso(saves[i - 1].value) }),
      new_values: JSON.stringify({
        event_date: iso(saves[i].value),
        ...(auditExtra[i] ?? {}),
      }),
      created_at: saves[i].at,
    })
  }
  return { id, animalId }
}

const plan = () => planFixes(db, { deployedAt: DEPLOYED_AT, since: '2026-12-14' })
const fixFor = (fixes, id) => fixes.find((f) => f.id === id)

// Stored 11:47Z for a calving the farmer logged at 09:47Z (11:47 SAST)
const STORED = Date.parse('2026-12-14T11:47:00.000Z')

describe('computeShiftMinutes', () => {
  it('counts trailing untouched (+offset) old-form edits after the hand-set save', () => {
    const save = (oldForm, deltaH) => ({
      atMs: 0,
      oldForm,
      deltaMs: deltaH === null ? null : deltaH * H,
    })
    expect(computeShiftMinutes([save(true, null)], 120)).toBe(120)
    expect(computeShiftMinutes([save(true, null), save(true, 2), save(true, 2)], 120)).toBe(360)
    expect(computeShiftMinutes([save(true, null), save(true, 24), save(true, 2)], 120)).toBe(240)
    expect(computeShiftMinutes([save(false, null)], 120)).toBe(0)
    expect(computeShiftMinutes([save(false, null), save(true, 2)], 120)).toBe(120)
  })
})

describe('planFixes', () => {
  it('create-only row from the old form → −2h', async () => {
    const { id } = await seedRow({ saves: [{ at: '2026-12-14T12:00:00.000Z', value: STORED }] })
    const { fixes } = await plan()
    expect(fixFor(fixes, id).new_event_date).toBe('2026-12-14T09:47:00.000Z')
    expect(fixFor(fixes, id).shift_minutes).toBe(120)
  })

  it('two untouched edits → −6h', async () => {
    const { id } = await seedRow({
      saves: [
        { at: '2026-12-14T12:00:00.000Z', value: STORED },
        { at: '2026-12-14T13:00:00.000Z', value: STORED + 2 * H },
        { at: '2026-12-14T14:00:00.000Z', value: STORED + 4 * H },
      ],
    })
    const { fixes } = await plan()
    expect(fixFor(fixes, id).new_event_date).toBe('2026-12-14T09:47:00.000Z')
  })

  it('an edit with a typed date resets the drift: typed + one untouched → −4h', async () => {
    const typed = Date.parse('2026-12-10T08:00:00.000Z') // typed 08:00 in the form, meant 06:00Z
    const { id } = await seedRow({
      saves: [
        { at: '2026-12-14T12:00:00.000Z', value: STORED },
        { at: '2026-12-14T13:00:00.000Z', value: typed },
        { at: '2026-12-14T14:00:00.000Z', value: typed + 2 * H },
      ],
    })
    const { fixes } = await plan()
    expect(fixFor(fixes, id).new_event_date).toBe('2026-12-10T06:00:00.000Z')
  })

  it('leaves a row saved by the new form alone', async () => {
    const { id } = await seedRow({ saves: [{ at: '2026-12-17T10:00:00.000Z', value: STORED }] })
    const { fixes } = await plan()
    expect(fixFor(fixes, id)).toBeUndefined()
  })

  it('fixes an old phone’s queued save that synced after the deploy (marked)', async () => {
    const { id } = await seedRow({
      saves: [{ at: '2026-12-17T10:00:00.000Z', value: STORED }],
      auditExtra: [{ _event_date_no_tz: true }],
    })
    const { fixes } = await plan()
    expect(fixFor(fixes, id).shift_minutes).toBe(120)
  })

  it('recomputes an insemination’s expected dates from the fixed date', async () => {
    // Logged 01:00 SAST on 15 Dec (23:00Z on the 14th), stored as 01:00Z on the 15th:
    // the expected dates were counted from the wrong day
    const stored = Date.parse('2026-12-15T01:00:00.000Z')
    const { id } = await seedRow({
      eventType: 'ai_insemination',
      saves: [{ at: '2026-12-15T00:00:00.000Z', value: stored }],
      extra: { expected_next_heat: '2027-01-05', expected_calving: '2027-09-24' },
    })
    const { fixes } = await plan()
    const fix = fixFor(fixes, id)
    expect(fix.new_event_date).toBe('2026-12-14T23:00:00.000Z')
    expect(fix.old_expected.expected_next_heat).toBe('2027-01-05')
    expect(fix.new_expected.expected_next_heat).toBe('2027-01-04')
    expect(fix.new_expected.expected_calving).toBe('2027-09-23')
    expect(fix.new_expected.expected_dry_off).toBe('2027-07-25')
    expect(fix.new_expected.expected_preg_check).toBe('2027-01-18')
  })

  it('restores a positive preg check’s expected dates wiped by an edit', async () => {
    const { id } = await seedRow({
      eventType: 'preg_check_positive',
      saves: [
        { at: '2026-12-14T12:00:00.000Z', value: STORED },
        { at: '2026-12-14T13:00:00.000Z', value: STORED + 2 * H },
      ],
      auditExtra: [{ expected_calving: '2027-05-01', expected_dry_off: '2027-03-02' }, {}],
    })
    const { fixes } = await plan()
    const fix = fixFor(fixes, id)
    expect(fix.new_event_date).toBe('2026-12-14T09:47:00.000Z') // stored 13:47Z − 4h
    expect(fix.new_expected.expected_calving).toBe('2027-05-01')
    expect(fix.new_expected.expected_dry_off).toBe('2027-03-02')
  })

  it('ignores rows created before --since', async () => {
    const { id } = await seedRow({ saves: [{ at: '2026-12-01T12:00:00.000Z', value: STORED }] })
    const { fixes } = await plan()
    expect(fixFor(fixes, id)).toBeUndefined()
  })

  it('lists an animal a breeding event brought back from dead, without changing it', async () => {
    const animalId = await createAnimal({ status: 'active' })
    await db('audit_log').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      user_id: ADMIN_ID,
      action: 'update',
      entity_type: 'animal',
      entity_id: animalId,
      new_values: JSON.stringify({ status: 'dead' }),
      created_at: '2026-12-15T14:42:00.000Z',
    })
    await db('breeding_events').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalId,
      event_type: 'calving',
      event_date: '2026-12-15T14:51:00.000Z',
      recorded_by: ADMIN_ID,
      created_at: '2026-12-15T14:51:00.000Z',
      updated_at: '2026-12-15T14:51:00.000Z',
    })
    const { suspects } = await plan()
    const s = suspects.find((x) => x.animal_id === animalId)
    expect(s).toMatchObject({ was: 'dead', status: 'active', event_type: 'calving' })
    expect((await db('animals').where({ id: animalId }).first()).status).toBe('active')
  })
})

describe('applyFixes', () => {
  it('updates the rows in one go and audits each with the reason', async () => {
    const { id } = await seedRow({ saves: [{ at: '2026-12-14T12:00:00.000Z', value: STORED }] })
    const { fixes } = await plan()
    expect(await applyFixes(db, fixes, 'test fix')).toBe(fixes.length)

    const row = await db('breeding_events').where({ id }).first()
    expect(new Date(row.event_date).toISOString()).toBe('2026-12-14T09:47:00.000Z')
    const entry = await db('audit_log')
      .where({ entity_id: id, action: 'update', entity_type: 'breeding_event' })
      .first()
    expect(JSON.parse(entry.new_values)._fix).toBe('test fix')
    // The fix's own audit entry is never an old-form save: a re-run leaves the row
    const again = await plan()
    expect(fixFor(again.fixes, id)).toBeUndefined()
  })
})

describe('audit marker for timezone-less saves (write service)', () => {
  async function auditOf(id, action) {
    const entry = await db('audit_log')
      .where({ entity_id: id, action, entity_type: 'breeding_event' })
      .orderBy('created_at', 'desc')
      .first()
    return JSON.parse(entry.new_values)
  }

  it('marks an old-format create and update, not a UTC one', async () => {
    const animalId = await createAnimal()
    const post = (event_date) =>
      request(app)
        .post('/api/breeding-events')
        .set('Authorization', adminToken())
        .send({ animal_id: animalId, event_type: 'heat_observed', event_date })
    const legacy = await post('2026-12-14T11:47')
    const modern = await post('2026-12-14T09:47:00.000Z')
    expect(legacy.status).toBe(201)
    expect((await auditOf(legacy.body.id, 'create'))._event_date_no_tz).toBe(true)
    expect((await auditOf(modern.body.id, 'create'))._event_date_no_tz).toBeUndefined()

    const patch = await request(app)
      .patch(`/api/breeding-events/${modern.body.id}`)
      .set('Authorization', adminToken())
      .send({ event_date: '2026-12-14T15:00' })
    expect(patch.status).toBe(200)
    expect((await auditOf(modern.body.id, 'update'))._event_date_no_tz).toBe(true)
  })
})

describe('review fixes (round 1)', () => {
  async function animalAudit(animalId, at, values) {
    await db('audit_log').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      user_id: ADMIN_ID,
      action: 'update',
      entity_type: 'animal',
      entity_id: animalId,
      new_values: JSON.stringify(values),
      created_at: at,
    })
  }
  async function calving(animalId, at) {
    await db('breeding_events').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalId,
      event_type: 'calving',
      event_date: at,
      recorded_by: ADMIN_ID,
      created_at: at,
      updated_at: at,
    })
  }

  it('still lists a revived animal after later edits audit her as active', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    await animalAudit(animalId, '2026-12-15T14:42:00.000Z', { status: 'dead' })
    await calving(animalId, '2026-12-15T14:51:00.000Z')
    await animalAudit(animalId, '2026-12-16T09:00:00.000Z', { status: 'active', name: 'Renamed' })
    await animalAudit(animalId, '2026-12-17T09:00:00.000Z', {
      status: 'pregnant',
      _breeding_event: { id: 'x', event_type: 'preg_check_positive' },
    })
    const { suspects } = await plan()
    expect(suspects.find((s) => s.animal_id === animalId)).toMatchObject({ was: 'dead' })
  })

  it('does not list an animal revived by hand before the event', async () => {
    const animalId = await createAnimal({ status: 'active' })
    await animalAudit(animalId, '2026-12-15T14:42:00.000Z', { status: 'dead' })
    await animalAudit(animalId, '2026-12-15T14:45:00.000Z', { status: 'active' })
    await calving(animalId, '2026-12-15T14:51:00.000Z')
    const { suspects } = await plan()
    expect(suspects.find((s) => s.animal_id === animalId)).toBeUndefined()
  })

  it('orders a create and an edit audited in the same second create-first', async () => {
    // Audit rows inserted edit-first, same timestamp (MySQL whole seconds)
    const animalId = await createAnimal()
    const id = randomUUID()
    await db('breeding_events').insert({
      id,
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalId,
      event_type: 'heat_observed',
      event_date: iso(STORED + 2 * H),
      recorded_by: ADMIN_ID,
      created_at: '2026-12-14T12:00:00.000Z',
      updated_at: '2026-12-14T12:00:00.000Z',
    })
    const base = {
      farm_id: DEFAULT_FARM_ID,
      user_id: ADMIN_ID,
      entity_type: 'breeding_event',
      entity_id: id,
      created_at: '2026-12-14T12:00:00.000Z',
    }
    await db('audit_log').insert({
      ...base,
      id: randomUUID(),
      action: 'update',
      old_values: JSON.stringify({ event_date: iso(STORED) }),
      new_values: JSON.stringify({ event_date: iso(STORED + 2 * H) }),
    })
    await db('audit_log').insert({
      ...base,
      id: randomUUID(),
      action: 'create',
      new_values: JSON.stringify({ event_date: iso(STORED) }),
    })
    const { fixes } = await plan()
    expect(fixFor(fixes, id).shift_minutes).toBe(240)
  })

  it('flags preg check dates taken back from the audit log', async () => {
    const { id } = await seedRow({
      eventType: 'preg_check_positive',
      saves: [{ at: '2026-12-14T12:00:00.000Z', value: STORED }],
      auditExtra: [{ expected_calving: '2027-05-01', expected_dry_off: '2027-03-02' }],
    })
    const { fixes } = await plan()
    expect(fixFor(fixes, id).restored).toBe(true)
  })
})

describe('review fixes (round 2)', () => {
  async function animalAudit(animalId, at, values) {
    await db('audit_log').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      user_id: ADMIN_ID,
      action: 'update',
      entity_type: 'animal',
      entity_id: animalId,
      new_values: JSON.stringify(values),
      created_at: at,
    })
  }
  async function event(animalId, type, eventDate, createdAt) {
    const id = randomUUID()
    await db('breeding_events').insert({
      id,
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalId,
      event_type: type,
      event_date: eventDate,
      recorded_by: ADMIN_ID,
      created_at: createdAt,
      updated_at: createdAt,
    })
    return id
  }
  async function eventAudit(id, action, oldMs, newMs, at) {
    await db('audit_log').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      user_id: ADMIN_ID,
      action,
      entity_type: 'breeding_event',
      entity_id: id,
      old_values: oldMs === null ? null : JSON.stringify({ event_date: iso(oldMs) }),
      new_values: JSON.stringify({ event_date: iso(newMs) }),
      created_at: at,
    })
  }

  it('the digest changes when the list changes (--apply needs the approved one)', async () => {
    await seedRow({ saves: [{ at: '2026-12-14T12:00:00.000Z', value: STORED }] })
    const first = digestOf((await plan()).fixes)
    expect(first).toMatch(/^[0-9a-f]{12}$/)
    expect(digestOf((await plan()).fixes)).toBe(first)
    await seedRow({
      saves: [{ at: '2026-12-17T10:00:00.000Z', value: STORED }],
      auditExtra: [{ _event_date_no_tz: true }],
    })
    expect(digestOf((await plan()).fixes)).not.toBe(first)
  })

  it('does not list an animal whose calving came after the deploy (20E kept her dead)', async () => {
    const animalId = await createAnimal({ status: 'active' })
    await animalAudit(animalId, '2026-12-17T09:00:00.000Z', { status: 'dead' })
    await event(animalId, 'calving', '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z')
    await animalAudit(animalId, '2026-12-18T09:00:00.000Z', { status: 'active' })
    const { suspects } = await plan()
    expect(suspects.find((s) => s.animal_id === animalId)).toBeUndefined()
  })

  it('lists an animal set dead before --since and revived after it', async () => {
    const animalId = await createAnimal({ status: 'active' })
    await animalAudit(animalId, '2026-12-10T09:00:00.000Z', { status: 'dead' })
    await event(animalId, 'calving', '2026-12-15T10:00:00.000Z', '2026-12-15T10:00:00.000Z')
    const { suspects } = await plan()
    expect(suspects.find((s) => s.animal_id === animalId)).toMatchObject({ was: 'dead' })
  })

  it('lists animals whose newest status event changes after the shift', async () => {
    // A negative check (−2h) and, 1h after it, a positive check edited once untouched (−4h)
    const animalId = await createAnimal({ status: 'pregnant' })
    const neg = await event(
      animalId,
      'preg_check_negative',
      iso(STORED - 3 * H),
      '2026-12-14T12:00:00.000Z'
    )
    await eventAudit(neg, 'create', null, STORED - 3 * H, '2026-12-14T12:00:00.000Z')
    const pos = await event(
      animalId,
      'preg_check_positive',
      iso(STORED - 2 * H),
      '2026-12-14T12:30:00.000Z'
    )
    await eventAudit(pos, 'create', null, STORED - 4 * H, '2026-12-14T12:30:00.000Z')
    await eventAudit(pos, 'update', STORED - 4 * H, STORED - 2 * H, '2026-12-14T13:00:00.000Z')
    const { reordered } = await plan()
    expect(reordered).toEqual([
      expect.objectContaining({
        status: 'pregnant',
        newest_before: 'preg_check_positive',
        newest_after: 'preg_check_negative',
      }),
    ])
  })

  it('marks old-format saves that arrive through sync push', async () => {
    const animalId = await createAnimal()
    const id = randomUUID()
    const push = (change) =>
      request(app)
        .post('/api/sync/push')
        .set('Authorization', adminToken())
        .send({ deviceId: randomUUID(), changes: [change] })
    const created = await push({
      entityType: 'breedingEvents',
      action: 'create',
      id,
      data: {
        id,
        animal_id: animalId,
        event_type: 'heat_observed',
        event_date: '2026-12-14T11:47',
      },
    })
    expect(created.body.results[0].status).toBe('applied')
    const updated = await push({
      entityType: 'breedingEvents',
      action: 'update',
      id,
      data: { event_date: '2026-12-14T13:47' },
    })
    expect(updated.body.results[0].status).toBe('applied')
    const entries = await db('audit_log')
      .where({ entity_type: 'breeding_event', entity_id: id })
      .select('action', 'new_values')
    for (const action of ['create', 'update']) {
      const entry = entries.find((e) => e.action === action)
      expect(JSON.parse(entry.new_values)._event_date_no_tz).toBe(true)
    }
  })
})
