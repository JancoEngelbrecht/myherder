// Phase 25: dismiss one alert of an event (not all of them), a heat alert stays two
// days, a late calving stays until it is logged; and the device's own list
// (client deriveUpcoming) gives the same answer as the server on the same data.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, ADMIN_ID, DEFAULT_FARM_ID } = require('./helpers/setup')
const { adminToken, workerToken } = require('./helpers/tokens')
const { farmClock, addDays } = require('../helpers/farmTime')
const { getDueByType } = require('../services/breedingDueService')
const { deriveUpcoming } = require('../../client/src/utils/breedingUpcoming')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

const DAY = 86400_000
const dateIn = (n: number) => addDays(farmClock().date, n)
const at = (n: number) => new Date(Date.now() + n * DAY).toISOString()
const iso = () => new Date().toISOString()

async function createAnimal(overrides = {}) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `DA-${id.slice(0, 6)}`,
    sex: 'female',
    status: 'active',
    ...overrides,
  })
  return id
}

async function addEvent(animalId, eventType, eventDate, extra = {}) {
  const id = randomUUID()
  const now = iso()
  await db('breeding_events').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    animal_id: animalId,
    event_type: eventType,
    event_date: eventDate,
    recorded_by: ADMIN_ID,
    created_at: now,
    updated_at: now,
    ...extra,
  })
  return id
}

async function upcoming() {
  const res = await request(app)
    .get('/api/breeding-events/upcoming')
    .set('Authorization', adminToken())
  expect(res.status).toBe(200)
  return res.body
}

/** Every alert for one animal, as `category:event id` (overdue = needsAttention). */
function alertsFor(body, animalId) {
  const out: string[] = []
  for (const key of ['heats', 'calvings', 'pregChecks', 'dryOffs']) {
    for (const row of body[key]) if (row.animal_id === animalId) out.push(`${key}:${row.id}`)
  }
  for (const row of body.needsAttention) {
    if (row.animal_id === animalId) out.push(`overdue-${row.alert_type}:${row.id}`)
  }
  return out.sort()
}

const dismiss = (id, body, token = workerToken()) =>
  request(app).patch(`/api/breeding-events/${id}/dismiss`).set('Authorization', token).send(body)

const push = (changes, token = workerToken()) =>
  request(app)
    .post('/api/sync/push')
    .set('Authorization', token)
    .send({ deviceId: randomUUID(), changes })

/** A pregnant cow served 25 days ago: preg check in 3 days, calving and dry-off ahead. */
async function servedCow() {
  const animalId = await createAnimal({ status: 'pregnant' })
  const eventId = await addEvent(animalId, 'ai_insemination', at(-25), {
    expected_next_heat: dateIn(0),
    expected_preg_check: dateIn(3),
    expected_calving: dateIn(5),
    expected_dry_off: dateIn(2),
  })
  return { animalId, eventId }
}

// ── A: dismiss one alert ──────────────────────────────────────────

describe('dismiss one alert of an event', () => {
  it('a dismissed heat leaves the same event’s preg check, calving and dry-off', async () => {
    const { animalId, eventId } = await servedCow()
    const res = await dismiss(eventId, { alert_type: 'heat', reason: 'not on heat' })
    expect(res.status).toBe(200)
    expect(res.body.dismissed_alerts).toEqual(['heat'])
    expect(res.body.dismissed_at).toBeNull()
    expect(alertsFor(await upcoming(), animalId)).toEqual(
      [`calvings:${eventId}`, `dryOffs:${eventId}`, `pregChecks:${eventId}`].sort()
    )
  })

  it('a dismissed overdue heat leaves Needs Attention; other overdue alerts stay', async () => {
    const animalId = await createAnimal()
    const eventId = await addEvent(animalId, 'ai_insemination', at(-40), {
      expected_next_heat: dateIn(-5),
      expected_preg_check: dateIn(-3),
    })
    await dismiss(eventId, { alert_type: 'heat' })
    expect(alertsFor(await upcoming(), animalId)).toEqual([`overdue-preg_check:${eventId}`])
  })

  it('the old whole-event dismiss (no alert_type) still hides every alert', async () => {
    const { animalId, eventId } = await servedCow()
    const res = await dismiss(eventId, {})
    expect(res.body.dismissed_at).toBeTruthy()
    expect(alertsFor(await upcoming(), animalId)).toEqual([])
  })

  it('a repeat dismiss changes nothing; a second type is added', async () => {
    const { eventId } = await servedCow()
    await dismiss(eventId, { alert_type: 'heat' })
    const again = await dismiss(eventId, { alert_type: 'heat' })
    expect(again.body.dismissed_alerts).toEqual(['heat'])
    const second = await dismiss(eventId, { alert_type: 'preg_check' })
    expect(second.body.dismissed_alerts).toEqual(['heat', 'preg_check'])
  })

  it('a second dismiss without a reason keeps the first reason', async () => {
    const { eventId } = await servedCow()
    await dismiss(eventId, { alert_type: 'heat', reason: 'not on heat' })
    await dismiss(eventId, { alert_type: 'dry_off' })
    expect((await db('breeding_events').where({ id: eventId }).first()).dismiss_reason).toBe(
      'not on heat'
    )
  })

  it('refuses an unknown alert type', async () => {
    const { eventId } = await servedCow()
    expect((await dismiss(eventId, { alert_type: 'heifer_ready' })).status).toBe(400)
  })

  it('dismiss-batch with items hides one alert of each event (mixed types)', async () => {
    const a = await servedCow()
    const b = await servedCow()
    const res = await request(app)
      .patch('/api/breeding-events/dismiss-batch')
      .set('Authorization', workerToken())
      .send({
        items: [
          { id: a.eventId, alert_type: 'heat' },
          { id: b.eventId, alert_type: 'preg_check' },
        ],
      })
    expect(res.status).toBe(200)
    expect(res.body.dismissed).toBe(2)
    const body = await upcoming()
    expect(alertsFor(body, a.animalId)).not.toContain(`heats:${a.eventId}`)
    expect(alertsFor(body, a.animalId)).toContain(`pregChecks:${a.eventId}`)
    expect(alertsFor(body, b.animalId)).toContain(`heats:${b.eventId}`)
    expect(alertsFor(body, b.animalId)).not.toContain(`pregChecks:${b.eventId}`)
    const audits = await db('audit_log').where({ entity_id: a.eventId, action: 'dismiss' })
    expect(audits).toHaveLength(1)
  })

  it('dismiss-batch refuses ids and items together', async () => {
    const a = await servedCow()
    const res = await request(app)
      .patch('/api/breeding-events/dismiss-batch')
      .set('Authorization', workerToken())
      .send({ ids: [a.eventId], items: [{ id: a.eventId, alert_type: 'heat' }] })
    expect(res.status).toBe(400)
  })

  it('getDueByType (the phone alerts) leaves a dismissed heat out', async () => {
    const { animalId, eventId } = await servedCow()
    await dismiss(eventId, { alert_type: 'heat' })
    const due = await getDueByType(db, DEFAULT_FARM_ID, {
      today: farmClock().date,
      types: ['heat'],
    })
    expect(due.heats.map((r) => r.animal_id)).not.toContain(animalId)
  })
})

describe('sync push: a dismiss is merged, never refused as stale', () => {
  it('unions the pushed list with the stored one, even from an old copy', async () => {
    const { eventId } = await servedCow()
    const oldBase = (await db('breeding_events').where({ id: eventId }).first()).updated_at
    // Another device dismissed the heat meanwhile (the event's updated_at moves on)
    await new Promise((r) => setTimeout(r, 1100))
    await dismiss(eventId, { alert_type: 'heat' })

    const res = await push([
      {
        entityType: 'breedingEvents',
        action: 'update',
        id: eventId,
        data: { id: eventId, dismissed_alerts: ['preg_check'] },
        baseUpdatedAt: oldBase,
      },
    ])
    expect(res.body.results[0].status).toBe('applied')
    expect(res.body.results[0].serverData.dismissed_alerts).toEqual(['heat', 'preg_check'])
  })

  it('an admin edit from an old copy is still refused as stale', async () => {
    const { eventId } = await servedCow()
    const oldBase = (await db('breeding_events').where({ id: eventId }).first()).updated_at
    await new Promise((r) => setTimeout(r, 1100))
    await dismiss(eventId, { alert_type: 'heat' })
    const res = await push(
      [
        {
          entityType: 'breedingEvents',
          action: 'update',
          id: eventId,
          data: { id: eventId, notes: 'late edit' },
          baseUpdatedAt: oldBase,
        },
      ],
      adminToken()
    )
    expect(res.body.results[0].status).toBe('conflict')
  })

  it('an event logged and dismissed offline arrives as one create with its list', async () => {
    const animalId = await createAnimal()
    const id = randomUUID()
    const res = await push([
      {
        entityType: 'breedingEvents',
        action: 'create',
        id,
        data: {
          id,
          animal_id: animalId,
          event_type: 'heat_observed',
          event_date: at(-21),
          dismissed_alerts: ['heat'],
        },
      },
    ])
    expect(res.body.results[0].status).toBe('applied')
    const row = await db('breeding_events').where({ id }).first()
    expect(JSON.parse(row.dismissed_alerts)).toEqual(['heat'])
    expect(alertsFor(await upcoming(), animalId)).not.toContain(`heats:${id}`)
  })
})

// ── B: heat window, late calvings ─────────────────────────────────

describe('heat stays two days; late calvings stay until logged', () => {
  it('heat today: coming up, heat_day 1', async () => {
    const animalId = await createAnimal()
    const id = await addEvent(animalId, 'heat_observed', at(-21), {
      expected_next_heat: dateIn(0),
    })
    const body = await upcoming()
    expect(body.heats.find((r) => r.id === id)?.heat_day).toBe(1)
  })

  it('heat yesterday: still coming up with heat_day 2, not overdue', async () => {
    const animalId = await createAnimal()
    const id = await addEvent(animalId, 'heat_observed', at(-22), {
      expected_next_heat: dateIn(-1),
    })
    const body = await upcoming()
    expect(body.heats.find((r) => r.id === id)?.heat_day).toBe(2)
    expect(alertsFor(body, animalId)).toEqual([`heats:${id}`])
  })

  it('heat 2 days ago: overdue', async () => {
    const animalId = await createAnimal()
    const id = await addEvent(animalId, 'heat_observed', at(-23), {
      expected_next_heat: dateIn(-2),
    })
    expect(alertsFor(await upcoming(), animalId)).toEqual([`overdue-heat:${id}`])
  })

  it('a heat ahead has no heat_day; day 2 sorts before day 1', async () => {
    const a = await createAnimal()
    const b = await createAnimal()
    const c = await createAnimal()
    const ahead = await addEvent(a, 'heat_observed', at(-18), { expected_next_heat: dateIn(3) })
    const day1 = await addEvent(b, 'heat_observed', at(-21), { expected_next_heat: dateIn(0) })
    const day2 = await addEvent(c, 'heat_observed', at(-22), { expected_next_heat: dateIn(-1) })
    const ids = (await upcoming()).heats.map((r) => r.id)
    expect(ids.indexOf(day2)).toBeLessThan(ids.indexOf(day1))
    expect((await upcoming()).heats.find((r) => r.id === ahead).heat_day).toBeUndefined()
  })

  it('push digest: the heat counts on both days', async () => {
    const animalId = await createAnimal()
    await addEvent(animalId, 'heat_observed', at(-22), { expected_next_heat: dateIn(-1) })
    const due = await getDueByType(db, DEFAULT_FARM_ID, { today: farmClock().date })
    expect(due.heats.map((r) => r.animal_id)).toContain(animalId)
  })

  it('a calving 45 days late stays in Needs Attention with days_late', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    const id = await addEvent(animalId, 'ai_insemination', at(-328), {
      expected_calving: dateIn(-45),
    })
    const item = (await upcoming()).needsAttention.find((r) => r.id === id)
    expect(item?.alert_type).toBe('calving')
    expect(item?.days_late).toBe(45)
  })

  it('a late calving clears once the calving is logged', async () => {
    const animalId = await createAnimal({ status: 'pregnant' })
    const id = await addEvent(animalId, 'ai_insemination', at(-328), {
      expected_calving: dateIn(-45),
    })
    await addEvent(animalId, 'calving', at(-1))
    expect(alertsFor(await upcoming(), animalId)).not.toContain(`overdue-calving:${id}`)
  })

  it('a late calving of a sold or dead cow is not listed', async () => {
    for (const status of ['sold', 'dead']) {
      const animalId = await createAnimal({ status })
      await addEvent(animalId, 'ai_insemination', at(-328), { expected_calving: dateIn(-45) })
      expect(alertsFor(await upcoming(), animalId)).toEqual([])
    }
  })

  it('a preg check 45 days overdue is gone (the 30-day window stays)', async () => {
    const animalId = await createAnimal()
    await addEvent(animalId, 'heat_observed', at(-80), { expected_preg_check: dateIn(-45) })
    expect(alertsFor(await upcoming(), animalId)).toEqual([])
  })
})

// ── Server and device agree on the same data ──────────────────────

describe('device list (deriveUpcoming) matches the server (getDueByType)', () => {
  it('same alerts, heat days and days late for every cow of the farm', async () => {
    // A spread of cases (the tests above add more cows to the same farm)
    const heatToday = await createAnimal()
    await addEvent(heatToday, 'heat_observed', at(-21), { expected_next_heat: dateIn(0) })
    const sold = await createAnimal({ status: 'sold' })
    await addEvent(sold, 'ai_insemination', at(-300), { expected_calving: dateIn(-20) })
    const legacy = await createAnimal()
    await addEvent(legacy, 'heat_observed', at(-21), {
      expected_next_heat: dateIn(0),
      dismissed_at: iso(),
    })
    const perType = await createAnimal()
    await addEvent(perType, 'ai_insemination', at(-30), {
      expected_next_heat: dateIn(-1),
      expected_preg_check: dateIn(5),
      dismissed_alerts: JSON.stringify(['heat']),
    })

    const [events, animals] = await Promise.all([
      db('breeding_events').where({ farm_id: DEFAULT_FARM_ID }),
      db('animals').where({ farm_id: DEFAULT_FARM_ID }),
    ])
    const now = Date.now()
    const server = await getDueByType(db, DEFAULT_FARM_ID, { today: farmClock(new Date(now)).date })
    const device = deriveUpcoming(events, animals, now)

    const shape = (list) =>
      list
        .map((r) => `${r.id}:${r.alert_type ?? ''}:${r.heat_day ?? ''}:${r.days_late ?? ''}`)
        .sort()
    for (const key of ['heats', 'calvings', 'pregChecks', 'dryOffs', 'needsAttention']) {
      expect({ key, rows: shape(device[key]) }).toEqual({ key, rows: shape(server[key]) })
    }
    expect(server.heats.length).toBeGreaterThan(0)
    expect(server.needsAttention.length).toBeGreaterThan(0)
  })
})
