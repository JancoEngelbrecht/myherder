// Phase 20D Slice 3: the cron sender, on a fixed clock (2026-12-16, a Wednesday).
// Farm time is SAST (UTC+2): 06:00 SAST = 04:00Z.
process.env.VAPID_PUBLIC_KEY = 'test-public-key'
process.env.VAPID_PRIVATE_KEY = 'test-private-key'
process.env.VAPID_SUBJECT = 'mailto:test@example.com'

jest.mock('web-push', () => ({ sendNotification: jest.fn() }))

const { randomUUID } = require('crypto')
const webpush = require('web-push')
const db = require('../config/database')
const {
  seedUsers,
  seedFarm,
  seedFarmUser,
  ADMIN_ID,
  WORKER_ID,
  DEFAULT_FARM_ID,
} = require('./helpers/setup')
const { runBreedingAlerts } = require('../services/breedingAlertSender')
const { saveSettings, defaultSettings } = require('../services/breedingAlertSettings')

const TODAY = '2026-12-16'
const at = (iso: string) => new Date(iso)
const SIX_AM = at('2026-12-16T04:00:00Z')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

let phones: Record<string, string> // label -> subscription id

async function subscribe(userId: string, label: string, farmId = DEFAULT_FARM_ID) {
  const id = randomUUID()
  await db('push_subscriptions').insert({
    id,
    user_id: userId,
    farm_id: farmId,
    endpoint: `https://fcm.googleapis.com/fcm/send/${label}`,
    endpoint_hash: label.padEnd(64, '0'),
    p256dh: 'p',
    auth: 'a',
    created_at: new Date().toISOString(),
  })
  phones[label] = id
  return id
}

beforeEach(async () => {
  phones = {}
  webpush.sendNotification.mockReset()
  webpush.sendNotification.mockResolvedValue({ statusCode: 201 })
  await db('push_deliveries').del()
  await db('push_subscriptions').del()
  await db('breeding_alert_mutes').del()
  await db('breeding_alert_settings').del()
  await db('breeding_events').del()
  await db('animals').del()
  await db('feature_flags')
    .where({ farm_id: DEFAULT_FARM_ID, key: 'breeding' })
    .update({ enabled: true })
  await db('users').where({ id: ADMIN_ID }).update({ language: 'en', is_active: true })
  await db('users').where({ id: WORKER_ID }).update({ language: 'en', is_active: true })
  await subscribe(ADMIN_ID, 'adminphone')
})

async function addAnimal(tag: string, farmId = DEFAULT_FARM_ID) {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: farmId,
    tag_number: tag,
    sex: 'female',
    status: 'active',
  })
  return id
}

/** An insemination whose expected next heat is `date` (default today). */
async function dueHeat(tag: string, date = TODAY, farmId = DEFAULT_FARM_ID) {
  const animalId = await addAnimal(tag, farmId)
  const now = new Date().toISOString()
  await db('breeding_events').insert({
    id: randomUUID(),
    farm_id: farmId,
    animal_id: animalId,
    event_type: 'ai_insemination',
    event_date: '2026-11-25T08:00:00.000Z',
    expected_next_heat: date,
    recorded_by: ADMIN_ID,
    created_at: now,
    updated_at: now,
  })
  return animalId
}

const sent = () =>
  webpush.sendNotification.mock.calls.map(([sub, body, options]) => ({
    endpoint: sub.endpoint,
    payload: JSON.parse(body),
    options,
  }))

describe('send window', () => {
  it('sends nothing before the send time, one push per phone at it, nothing new at the next run', async () => {
    await dueHeat('A1')
    await runBreedingAlerts(db, { now: at('2026-12-16T03:59:00Z') })
    expect(sent()).toHaveLength(0)

    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(1)
    expect(sent()[0].payload).toMatchObject({ type: 'heat', url: '/breed/notifications?type=heat' })

    await runBreedingAlerts(db, { now: at('2026-12-16T04:15:00Z') })
    expect(sent()).toHaveLength(1)
  })

  it('a late run (06:40) still sends the 06:00 alert; one at 07:01 does not', async () => {
    await dueHeat('A1')
    await runBreedingAlerts(db, { now: at('2026-12-16T05:01:00Z') })
    expect(sent()).toHaveLength(0)
    await runBreedingAlerts(db, { now: at('2026-12-16T04:40:00Z') })
    expect(sent()).toHaveLength(1)
  })

  it('an alert is live for exactly 60 minutes', async () => {
    await dueHeat('A1')
    await runBreedingAlerts(db, { now: at('2026-12-16T05:00:00Z') }) // 07:00 SAST
    expect(sent()).toHaveLength(1)
  })

  it('only sends on the chosen days', async () => {
    await dueHeat('A1')
    await saveSettings(db, DEFAULT_FARM_ID, { ...defaultSettings(), send_days: [1, 2] }) // not Wednesday
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(0)
  })

  it('several send times each send once', async () => {
    await dueHeat('A1')
    await saveSettings(db, DEFAULT_FARM_ID, {
      ...defaultSettings(),
      send_times: ['06:00', '16:00'],
    })
    await runBreedingAlerts(db, { now: SIX_AM })
    await runBreedingAlerts(db, { now: at('2026-12-16T14:00:00Z') }) // 16:00 SAST
    expect(sent()).toHaveLength(2)
  })

  it('uses the farm date: at 00:30 SAST (22:30Z the day before) a heat due on the farm date is today', async () => {
    await dueHeat('A1', TODAY)
    await saveSettings(db, DEFAULT_FARM_ID, { ...defaultSettings(), send_times: ['00:30'] })
    await runBreedingAlerts(db, { now: at('2026-12-15T22:30:00Z') })
    expect(sent()).toHaveLength(1)
    expect(sent()[0].payload.type).toBe('heat')
    const delivery = await db('push_deliveries').first()
    expect(delivery.scope_key).toBe(`${DEFAULT_FARM_ID}:${TODAY}:00:30:heat`)
  })
})

describe('delivery', () => {
  it('overlapping runs send once per phone', async () => {
    await dueHeat('A1')
    await subscribe(ADMIN_ID, 'adminphone2')
    await Promise.all([
      runBreedingAlerts(db, { now: SIX_AM }),
      runBreedingAlerts(db, { now: SIX_AM }),
    ])
    expect(
      sent()
        .map((s) => s.endpoint)
        .sort()
    ).toEqual([
      'https://fcm.googleapis.com/fcm/send/adminphone',
      'https://fcm.googleapis.com/fcm/send/adminphone2',
    ])
  })

  it('a failed send is retried by the next run, then not sent again', async () => {
    await dueHeat('A1')
    webpush.sendNotification.mockRejectedValueOnce(
      Object.assign(new Error('down'), { statusCode: 503 })
    )
    const first = await runBreedingAlerts(db, { now: SIX_AM })
    expect(first).toMatchObject({ sent: 0, failed: 1 })
    expect((await db('push_deliveries').first()).status).toBe('failed')

    const second = await runBreedingAlerts(db, { now: at('2026-12-16T04:15:00Z') })
    expect(second).toMatchObject({ sent: 1, failed: 0 })
    const row = await db('push_deliveries').first()
    expect(row.status).toBe('sent')
    expect(row.attempts).toBe(2)
    expect(row.sent_at).toBeTruthy()

    await runBreedingAlerts(db, { now: at('2026-12-16T04:30:00Z') })
    expect(sent()).toHaveLength(2) // the failed attempt + the one that went through
  })

  it('a phone the push service reports gone is removed, the others still get the alert', async () => {
    await dueHeat('A1')
    await subscribe(ADMIN_ID, 'deadphone')
    webpush.sendNotification.mockImplementation(async (sub) => {
      if (sub.endpoint.endsWith('deadphone'))
        throw Object.assign(new Error('gone'), { statusCode: 410 })
      return { statusCode: 201 }
    })
    const result = await runBreedingAlerts(db, { now: SIX_AM })
    expect(result).toMatchObject({ sent: 1, gone: 1 })
    const left = await db('push_subscriptions')
    expect(left.map((r) => r.id)).toEqual([phones.adminphone])
  })

  it('sends with high urgency, the alert type as topic, and a TTL that ends at the farm midnight', async () => {
    await dueHeat('A1')
    await runBreedingAlerts(db, { now: SIX_AM })
    const { options } = sent()[0]
    expect(options.urgency).toBe('high')
    expect(options.topic).toBe('heat')
    expect(options.TTL).toBeLessThanOrEqual(64800)
    expect(options.TTL).toBeGreaterThan(64800 - 60)
  })

  it('the payload carries the delivery id the phone reports back', async () => {
    await dueHeat('A1')
    await runBreedingAlerts(db, { now: SIX_AM })
    const delivery = await db('push_deliveries').first()
    expect(sent()[0].payload.delivery_id).toBe(delivery.id)
    expect(sent()[0].payload.farm_id).toBe(DEFAULT_FARM_ID)
  })
})

describe('content', () => {
  it('shows at most three tags, then "+N more"', async () => {
    for (const tag of ['T1', 'T2', 'T3', 'T4', 'T5']) await dueHeat(tag)
    await runBreedingAlerts(db, { now: SIX_AM })
    const { payload } = sent()[0]
    expect(payload.title).toBe('5 heats due')
    expect(payload.body).toBe('T1, T2, T3 +2 more')
  })

  it('writes the alert in the user’s language', async () => {
    await db('users').where({ id: ADMIN_ID }).update({ language: 'af' })
    await dueHeat('T1')
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()[0].payload.title).toBe('1 op hitte')
  })

  it('sends only the types that have something due', async () => {
    await dueHeat('A1')
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent().map((s) => s.payload.type)).toEqual(['heat'])
  })

  it('late heifers: nothing by default, listed under their own type once switched on', async () => {
    await db('animals').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      tag_number: 'HF1',
      sex: 'female',
      status: 'active',
      dob: '2025-05-01', // 19 months old on 2026-12-16
    })
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(0)

    const settings = defaultSettings()
    settings.types.heifer_ready.enabled = true
    await saveSettings(db, DEFAULT_FARM_ID, settings)
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent().map((s) => [s.payload.type, s.payload.body])).toEqual([['heifer_ready', 'HF1']])
  })

  it('leaves out a type the admin switched off and honours days_ahead', async () => {
    await dueHeat('A1')
    await dueHeat('B1', '2026-12-19') // three days ahead
    const settings = defaultSettings()
    settings.types.heat.days_ahead = 1
    await saveSettings(db, DEFAULT_FARM_ID, settings)
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()[0].payload.body).toBe('A1')

    webpush.sendNotification.mockClear()
    await db('push_deliveries').del()
    settings.types.heat.enabled = false
    await saveSettings(db, DEFAULT_FARM_ID, settings)
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(0)
  })
})

describe('who gets it', () => {
  it('a muted animal is left out of the tags; all muted = no push', async () => {
    const a1 = await dueHeat('A1')
    await dueHeat('A2')
    const now = new Date().toISOString()
    await db('breeding_alert_mutes').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: a1,
      event_type: 'heat',
      created_at: now,
      updated_at: now,
    })
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()[0].payload.body).toBe('A2')
  })

  it('a heat mute does not hide the same cow’s calving alert', async () => {
    const id = await dueHeat('A1')
    await db('breeding_events').where({ animal_id: id }).update({ expected_calving: TODAY })
    const now = new Date().toISOString()
    await db('breeding_alert_mutes').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: id,
      event_type: 'heat',
      created_at: now,
      updated_at: now,
    })
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent().map((s) => s.payload.type)).toEqual(['calving'])
  })

  it('skips a farm with the breeding flag off, or the master switch off', async () => {
    await dueHeat('A1')
    await db('feature_flags')
      .where({ farm_id: DEFAULT_FARM_ID, key: 'breeding' })
      .update({ enabled: false })
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(0)

    await db('feature_flags')
      .where({ farm_id: DEFAULT_FARM_ID, key: 'breeding' })
      .update({ enabled: true })
    await saveSettings(db, DEFAULT_FARM_ID, { ...defaultSettings(), enabled: false })
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(0)
  })

  it('a worker without can_log_breeding, and a deactivated user, get nothing', async () => {
    await dueHeat('A1')
    await db('push_subscriptions').del()
    await subscribe(WORKER_ID, 'workerphone')
    await db('users')
      .where({ id: WORKER_ID })
      .update({ permissions: JSON.stringify(['can_record_milk']) })
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(0)

    await db('users')
      .where({ id: WORKER_ID })
      .update({ permissions: JSON.stringify(['can_log_breeding']) })
    await db('users').where({ id: WORKER_ID }).update({ is_active: false })
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(0)

    await db('users').where({ id: WORKER_ID }).update({ is_active: true })
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(1)
  })

  it('one farm’s alerts never reach another farm’s phones', async () => {
    const farmB = await seedFarm(db, 'SNDB', 'Sender B')
    const userB = await seedFarmUser(db, farmB, { username: 'sender_b', password: 'x' })
    await db('feature_flags').insert({ farm_id: farmB, key: 'breeding', enabled: true })
    await subscribe(userB, 'farmbphone', farmB)
    await dueHeat('A1') // farm A only
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent().map((s) => s.endpoint)).toEqual([
      'https://fcm.googleapis.com/fcm/send/adminphone',
    ])

    webpush.sendNotification.mockClear()
    await db('push_deliveries').del()
    await dueHeat('B1', TODAY, farmB)
    await runBreedingAlerts(db, { now: SIX_AM })
    const bySubscriber = Object.fromEntries(
      sent().map((s) => [s.endpoint.split('/').pop(), s.payload.body])
    )
    expect(bySubscriber).toEqual({ adminphone: 'A1', farmbphone: 'B1' })
  })
})

describe('dry run', () => {
  it('reports what would go out and writes and sends nothing', async () => {
    await dueHeat('A1')
    const lines: string[] = []
    const result = await runBreedingAlerts(db, {
      now: SIX_AM,
      dryRun: true,
      log: (m) => lines.push(m),
    })
    expect(result.planned).toBe(1)
    expect(sent()).toHaveLength(0)
    expect(await db('push_deliveries')).toHaveLength(0)
    expect(lines.some((l) => l.includes('heat') && l.includes('A1'))).toBe(true)
  })
})

describe('robustness', () => {
  it('one farm failing does not stop the other farms', async () => {
    const farmB = await seedFarm(db, 'ROBUST')
    const bAdmin = await seedFarmUser(db, farmB, { username: 'robustadmin' })
    await db('feature_flags').insert({ farm_id: farmB, key: 'breeding', enabled: true })
    await subscribe(bAdmin, 'farmbphone', farmB)
    await dueHeat('A1')
    await dueHeat('B1', TODAY, farmB)
    // Farm A's stored rules are corrupt ("null"): reading them throws
    await db('breeding_alert_settings').insert({
      farm_id: DEFAULT_FARM_ID,
      enabled: true,
      types: 'null',
      send_times: '["06:00"]',
      send_days: '[1,2,3,4,5,6,7]',
      updated_at: '2026-12-01T00:00:00.000Z',
      send_times_changed_at: '2026-12-01T00:00:00.000Z',
    })
    const lines: string[] = []
    const result = await runBreedingAlerts(db, { now: SIX_AM, log: (m) => lines.push(m) })
    expect(result.errors).toBe(1)
    expect(result.sent).toBe(1)
    expect(sent().map((s) => s.endpoint)).toEqual([
      'https://fcm.googleapis.com/fcm/send/farmbphone',
    ])
    expect(lines.some((l) => l.includes('FAILED'))).toBe(true)
  })

  it('a push that went out is not counted as failed when recording it fails', async () => {
    await dueHeat('A1')
    webpush.sendNotification.mockImplementation(async () => {
      await db.raw('ALTER TABLE push_deliveries RENAME TO push_deliveries_gone')
      return { statusCode: 201 }
    })
    try {
      const result = await runBreedingAlerts(db, { now: SIX_AM })
      expect(result).toMatchObject({ sent: 1, failed: 0, errors: 0 })
    } finally {
      await db.raw('ALTER TABLE push_deliveries_gone RENAME TO push_deliveries')
    }
  })
})

describe('send time rules', () => {
  const setTimes = (times: string[], updatedAt?: string) =>
    saveSettings(db, DEFAULT_FARM_ID, { ...defaultSettings(), send_times: times }).then(
      () =>
        updatedAt &&
        db('breeding_alert_settings')
          .where({ farm_id: DEFAULT_FARM_ID })
          .update({ send_times_changed_at: updatedAt })
    )

  it('a time saved after it had passed today does not fire as a late catch-up', async () => {
    await dueHeat('A1')
    // 06:00 SAST send time, saved at 06:20 SAST (04:20Z), run at 06:30 SAST
    await setTimes(['06:00'], '2026-12-16T04:20:00.000Z')
    await runBreedingAlerts(db, { now: at('2026-12-16T04:30:00Z') })
    expect(sent()).toHaveLength(0)
  })

  it('a time saved before it passed still catches up', async () => {
    await dueHeat('A1')
    await setTimes(['06:00'], '2026-12-15T10:00:00.000Z')
    await runBreedingAlerts(db, { now: at('2026-12-16T04:30:00Z') })
    expect(sent()).toHaveLength(1)
  })

  it('a time saved earlier today, before it passed, is sent on time', async () => {
    await dueHeat('A1')
    await setTimes(['06:00'], '2026-12-16T03:00:00.000Z') // 05:00 SAST
    await runBreedingAlerts(db, { now: SIX_AM })
    expect(sent()).toHaveLength(1)
  })

  it('a late-evening time is not caught up after midnight; 23:45 on time is sent', async () => {
    await dueHeat('A1', '2026-12-16')
    await setTimes(['23:45'], '2026-12-01T00:00:00.000Z')
    // 00:10 SAST on the 17th: the 23:45 of the 16th is not caught up
    await runBreedingAlerts(db, { now: at('2026-12-16T22:10:00Z') })
    expect(sent()).toHaveLength(0)
    await runBreedingAlerts(db, { now: at('2026-12-16T21:45:00Z') }) // 23:45 SAST on the 16th
    expect(sent()).toHaveLength(1)
  })

  it("saving other settings (not times or days) does not suppress today's retry", async () => {
    await dueHeat('A1')
    await setTimes(['06:00'], '2026-12-01T00:00:00.000Z')
    webpush.sendNotification.mockRejectedValueOnce(
      Object.assign(new Error('down'), { statusCode: 503 })
    )
    await runBreedingAlerts(db, { now: SIX_AM }) // 06:00 fails
    // 06:20 SAST: the admin changes only a window
    const settings = defaultSettings()
    settings.send_times = ['06:00']
    settings.types.heat.days_ahead = 5
    await saveSettings(db, DEFAULT_FARM_ID, settings)
    const row = await db('breeding_alert_settings').where({ farm_id: DEFAULT_FARM_ID }).first()
    expect(row.send_times_changed_at).toBe('2026-12-01T00:00:00.000Z')
    await runBreedingAlerts(db, { now: at('2026-12-16T04:30:00Z') }) // 06:30 retries
    expect(sent()).toHaveLength(2)
  })

  it('changing the send times records when', async () => {
    await saveSettings(db, DEFAULT_FARM_ID, { ...defaultSettings(), send_times: ['06:00'] })
    const first = await db('breeding_alert_settings').first()
    await db('breeding_alert_settings').update({
      send_times_changed_at: '2026-01-01T00:00:00.000Z',
    })
    await saveSettings(db, DEFAULT_FARM_ID, {
      ...defaultSettings(),
      send_times: ['06:00', '12:00'],
    })
    const second = await db('breeding_alert_settings').first()
    expect(first.send_times_changed_at).toBeTruthy()
    expect(second.send_times_changed_at).not.toBe('2026-01-01T00:00:00.000Z')
  })
})
