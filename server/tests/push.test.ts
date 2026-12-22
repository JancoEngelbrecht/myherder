// Phase 20D Slice 1: push device registration, test push, delivery receipts
process.env.VAPID_PUBLIC_KEY = 'test-public-key'
process.env.VAPID_PRIVATE_KEY = 'test-private-key'
process.env.VAPID_SUBJECT = 'mailto:test@example.com'

jest.mock('web-push', () => ({ sendNotification: jest.fn() }))

const { randomUUID } = require('crypto')
const request = require('supertest')
const webpush = require('web-push')
const app = require('../app')
const db = require('../config/database')
const {
  seedUsers,
  seedFarm,
  seedFarmUser,
  tokenForFarm,
  ADMIN_ID,
  WORKER_ID,
  DEFAULT_FARM_ID,
} = require('./helpers/setup')
const { adminToken, workerToken, workerTokenWith } = require('./helpers/tokens')
const { farmClock } = require('../helpers/farmTime')

const ENDPOINT_A = 'https://fcm.googleapis.com/fcm/send/phone-a'
const ENDPOINT_B = 'https://updates.push.services.mozilla.com/wpush/v2/phone-b'
const keys = { p256dh: 'p256dh-key', auth: 'auth-key' }

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

beforeEach(async () => {
  webpush.sendNotification.mockReset()
  webpush.sendNotification.mockResolvedValue({ statusCode: 201 })
  await db('push_deliveries').del()
  await db('push_subscriptions').del()
})

const subscribe = (token, endpoint = ENDPOINT_A) =>
  request(app).post('/api/push/subscribe').set('Authorization', token).send({ endpoint, keys })

describe('POST /api/push/subscribe', () => {
  it('stores a subscription, and repeating it is idempotent', async () => {
    const first = await subscribe(adminToken())
    expect(first.status).toBe(201)
    const second = await subscribe(adminToken())
    expect(second.status).toBe(200)
    const rows = await db('push_subscriptions').where({ user_id: ADMIN_ID })
    expect(rows).toHaveLength(1)
    expect(rows[0].farm_id).toBe(DEFAULT_FARM_ID)
    expect(rows[0].endpoint).toBe(ENDPOINT_A)
  })

  it('the same phone registering 4 times at once: no error, one row', async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => subscribe(adminToken())))
    for (const res of results) expect([200, 201]).toContain(res.status)
    const rows = await db('push_subscriptions').where({ user_id: ADMIN_ID })
    expect(rows).toHaveLength(1)
  })

  it('refreshes the keys and last_seen_at of an existing phone', async () => {
    await subscribe(adminToken())
    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', adminToken())
      .send({ endpoint: ENDPOINT_A, keys: { p256dh: 'rotated', auth: 'rotated-auth' } })
    const row = await db('push_subscriptions').where({ user_id: ADMIN_ID }).first()
    expect(row.p256dh).toBe('rotated')
    expect(row.last_seen_at).toBeTruthy()
  })

  it('rejects a non-https endpoint and missing keys', async () => {
    const http = await subscribe(adminToken(), 'http://push.example.com/x')
    expect(http.status).toBe(400)
    const noKeys = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', adminToken())
      .send({ endpoint: ENDPOINT_A })
    expect(noKeys.status).toBe(400)
  })

  it('a shared phone belongs to whoever enabled alerts on it last', async () => {
    await subscribe(adminToken())
    await subscribe(workerToken())
    const rows = await db('push_subscriptions')
    expect(rows.map((r) => r.user_id)).toEqual([WORKER_ID])
  })

  it('a worker without can_log_breeding gets 403', async () => {
    const res = await subscribe(await workerTokenWith(['can_record_milk']))
    expect(res.status).toBe(403)
    expect(await db('push_subscriptions')).toHaveLength(0)
  })
})

describe('POST /api/push/unsubscribe', () => {
  it("removes the caller's phone only", async () => {
    await subscribe(adminToken(), ENDPOINT_A)
    await subscribe(workerToken(), ENDPOINT_B)
    const res = await request(app)
      .post('/api/push/unsubscribe')
      .set('Authorization', workerToken())
      .send({ endpoint: ENDPOINT_A })
    expect(res.status).toBe(204)
    expect(await db('push_subscriptions')).toHaveLength(2)
    await request(app)
      .post('/api/push/unsubscribe')
      .set('Authorization', workerToken())
      .send({ endpoint: ENDPOINT_B })
    expect((await db('push_subscriptions')).map((r) => r.user_id)).toEqual([ADMIN_ID])
  })
})

describe('GET /api/push/vapid-key and /status', () => {
  it('returns the public key and counts only the caller’s phones in this farm', async () => {
    const farmB = await seedFarm(db, 'PUSHB', 'Push B')
    const userB = await seedFarmUser(db, farmB, { username: 'push_b', password: 'x' })
    await subscribe(adminToken(), ENDPOINT_A)
    await subscribe(tokenForFarm(farmB, userB), ENDPOINT_B)

    const key = await request(app).get('/api/push/vapid-key').set('Authorization', adminToken())
    expect(key.body).toEqual({ publicKey: 'test-public-key' })
    const status = await request(app).get('/api/push/status').set('Authorization', adminToken())
    expect(status.body).toEqual({ configured: true, devices: 1 })
  })
})

describe('POST /api/push/test', () => {
  it('sends with high urgency and a TTL that ends at the farm midnight', async () => {
    await subscribe(adminToken())
    const res = await request(app).post('/api/push/test').set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ sent: 1, failed: 0, gone: 0 })

    const [subscription, body, options] = webpush.sendNotification.mock.calls[0]
    expect(subscription.endpoint).toBe(ENDPOINT_A)
    expect(JSON.parse(body).type).toBe('test')
    expect(options.urgency).toBe('high')
    expect(options.TTL).toBeGreaterThanOrEqual(0)
    expect(options.TTL).toBeLessThanOrEqual(farmClock().secondsToMidnight)
    expect(options.topic).toBe('test')
  })

  it('removes a phone the push service reports gone, and counts failures', async () => {
    await subscribe(adminToken(), ENDPOINT_A)
    await subscribe(adminToken(), ENDPOINT_B)
    webpush.sendNotification.mockImplementation(async (sub) => {
      if (sub.endpoint === ENDPOINT_A) throw Object.assign(new Error('gone'), { statusCode: 410 })
      throw Object.assign(new Error('down'), { statusCode: 503 })
    })
    const res = await request(app).post('/api/push/test').set('Authorization', adminToken())
    expect(res.body).toEqual({ sent: 0, failed: 1, gone: 1 })
    const left = await db('push_subscriptions')
    expect(left.map((r) => r.endpoint)).toEqual([ENDPOINT_B])
  })

  it('404 when this user has no phone registered', async () => {
    const res = await request(app).post('/api/push/test').set('Authorization', adminToken())
    expect(res.status).toBe(404)
  })
})

describe('POST /api/push/shown', () => {
  async function seedDelivery(token) {
    await subscribe(token)
    const sub = await db('push_subscriptions').first()
    const id = randomUUID()
    await db('push_deliveries').insert({
      id,
      farm_id: DEFAULT_FARM_ID,
      scope_key: 'k',
      subscription_id: sub.id,
      status: 'sent',
      created_at: new Date().toISOString(),
    })
    return id
  }

  it('records the receipt for the caller’s own delivery', async () => {
    const id = await seedDelivery(adminToken())
    const res = await request(app)
      .post('/api/push/shown')
      .set('Authorization', adminToken())
      .send({ delivery_id: id })
    expect(res.status).toBe(200)
    expect((await db('push_deliveries').where({ id }).first()).shown_at).toBeTruthy()
  })

  it('404 for another user’s delivery or another farm’s, and shown_at stays empty', async () => {
    const id = await seedDelivery(adminToken())
    const sameFarm = await request(app)
      .post('/api/push/shown')
      .set('Authorization', workerToken())
      .send({ delivery_id: id })
    expect(sameFarm.status).toBe(404)

    const farmB = await seedFarm(db, 'PUSHC', 'Push C')
    const userB = await seedFarmUser(db, farmB, { username: 'push_c', password: 'x' })
    const otherFarm = await request(app)
      .post('/api/push/shown')
      .set('Authorization', tokenForFarm(farmB, userB))
      .send({ delivery_id: id })
    expect(otherFarm.status).toBe(404)
    expect((await db('push_deliveries').where({ id }).first()).shown_at).toBeNull()
  })
})

describe('endpoint allow-list and limits', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://web.push.apple.com/abc',
    'https://api.push.apple.com/3/device/abc',
  ])('accepts %s', async (endpoint) => {
    expect((await subscribe(adminToken(), endpoint)).status).toBe(201)
  })

  it.each([
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/x',
    'https://10.0.0.5/x',
    'https://evil.example.com/fcm.googleapis.com',
    'https://fcm.googleapis.com.evil.example.com/x',
    'https://evilpush.apple.com.example.org/x',
    'https://user:pass@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'http://fcm.googleapis.com/x',
  ])('rejects %s', async (endpoint) => {
    const res = await subscribe(adminToken(), endpoint)
    expect(res.status).toBe(400)
    expect(await db('push_subscriptions')).toHaveLength(0)
  })

  it('PUSH_ENDPOINT_HOSTS_EXTRA allows an extra host, and only that host', async () => {
    process.env.PUSH_ENDPOINT_HOSTS_EXTRA = 'fakepush'
    try {
      expect((await subscribe(adminToken(), 'https://fakepush:8443/push/1')).status).toBe(201)
      expect((await subscribe(adminToken(), 'https://other:8443/push/1')).status).toBe(400)
    } finally {
      delete process.env.PUSH_ENDPOINT_HOSTS_EXTRA
    }
  })

  it('keeps at most 10 phones per user: the oldest are removed', async () => {
    for (let i = 0; i < 12; i++) {
      await subscribe(adminToken(), `https://fcm.googleapis.com/fcm/send/phone-${i}`)
      await db('push_subscriptions')
        .where({ endpoint: `https://fcm.googleapis.com/fcm/send/phone-${i}` })
        .update({ created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() })
    }
    const left = (await db('push_subscriptions').where({ user_id: ADMIN_ID })).map(
      (r) => r.endpoint
    )
    expect(left).toHaveLength(10)
    expect(left).not.toContain('https://fcm.googleapis.com/fcm/send/phone-0')
    expect(left).toContain('https://fcm.googleapis.com/fcm/send/phone-11')
  })

  it('rate-limits test pushes to 5 per 10 minutes per user', async () => {
    await subscribe(workerToken())
    const statuses = []
    for (let i = 0; i < 6; i++) {
      statuses.push(
        (await request(app).post('/api/push/test').set('Authorization', workerToken())).status
      )
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429])
  })
})

describe('the phone follows whoever is logged in', () => {
  const { runBreedingAlerts } = require('../services/breedingAlertSender')

  async function otherFarmUser(code: string, { permissions }: { permissions?: string[] } = {}) {
    const farmId = await seedFarm(db, code, `Farm ${code}`)
    const perms = permissions ?? ['can_log_breeding']
    const userId = await seedFarmUser(db, farmId, {
      username: `u_${code}`,
      password: 'x',
      role: 'worker',
      permissions: perms,
    })
    await db('feature_flags').insert({ farm_id: farmId, key: 'breeding', enabled: true })
    const token = tokenForFarm(farmId, userId, { role: 'worker', permissions: perms })
    return { farmId, userId, token }
  }

  it('user B (another farm) logging in on the same phone takes it over from user A', async () => {
    const b = await otherFarmUser('SHAREB')
    await subscribe(adminToken(), ENDPOINT_A)
    await subscribe(b.token, ENDPOINT_A)
    const rows = await db('push_subscriptions')
    expect(rows).toHaveLength(1)
    expect(rows[0].user_id).toBe(b.userId)
    expect(rows[0].farm_id).toBe(b.farmId)
  })

  it('release removes the phone whoever owned it, for a user who may not get alerts', async () => {
    await subscribe(adminToken(), ENDPOINT_A)
    await subscribe(adminToken(), ENDPOINT_B)
    const noAlerts = await otherFarmUser('SHARENO', { permissions: ['can_record_milk'] })
    // Not allowed to subscribe ...
    expect((await subscribe(noAlerts.token, ENDPOINT_A)).status).toBe(403)
    // ... but may release the phone it holds
    const res = await request(app)
      .post('/api/push/release')
      .set('Authorization', noAlerts.token)
      .send({ endpoint: ENDPOINT_A })
    expect(res.status).toBe(204)
    // only that exact endpoint
    expect((await db('push_subscriptions')).map((r) => r.endpoint)).toEqual([ENDPOINT_B])
  })

  it('release needs a login and a valid endpoint', async () => {
    expect(
      (await request(app).post('/api/push/release').send({ endpoint: ENDPOINT_A })).status
    ).toBe(401)
    const res = await request(app)
      .post('/api/push/release')
      .set('Authorization', adminToken())
      .send({ endpoint: 'not a url' })
    expect(res.status).toBe(400)
  })

  it('logout (release) stops the alerts: nothing is sent to that phone', async () => {
    const heatAnimal = randomUUID()
    await db('animals').insert({
      id: heatAnimal,
      farm_id: DEFAULT_FARM_ID,
      tag_number: 'FOLLOW1',
      sex: 'female',
      status: 'active',
    })
    const now = new Date().toISOString()
    await db('breeding_events').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: heatAnimal,
      event_type: 'ai_insemination',
      event_date: '2026-11-25T08:00:00.000Z',
      expected_next_heat: '2026-12-16',
      created_at: now,
      updated_at: now,
    })
    await subscribe(adminToken(), ENDPOINT_A)
    await request(app)
      .post('/api/push/release')
      .set('Authorization', adminToken())
      .send({ endpoint: ENDPOINT_A })
    await runBreedingAlerts(db, { now: new Date('2026-12-16T04:00:00Z') })
    expect(webpush.sendNotification).not.toHaveBeenCalled()
    await db('breeding_events').where({ animal_id: heatAnimal }).del()
    await db('animals').where({ id: heatAnimal }).del()
  })

  it("after the phone moves to another farm, the first farm's alert never reaches it", async () => {
    const heatAnimal = randomUUID()
    await db('animals').insert({
      id: heatAnimal,
      farm_id: DEFAULT_FARM_ID,
      tag_number: 'FOLLOW2',
      sex: 'female',
      status: 'active',
    })
    const now = new Date().toISOString()
    await db('breeding_events').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: heatAnimal,
      event_type: 'ai_insemination',
      event_date: '2026-11-25T08:00:00.000Z',
      expected_next_heat: '2026-12-16',
      created_at: now,
      updated_at: now,
    })
    await subscribe(adminToken(), ENDPOINT_A)
    const b = await otherFarmUser('SHAREC')
    await subscribe(b.token, ENDPOINT_A)
    await runBreedingAlerts(db, { now: new Date('2026-12-16T04:00:00Z') })
    expect(webpush.sendNotification).not.toHaveBeenCalled() // farm B has nothing due
    await db('breeding_events').where({ animal_id: heatAnimal }).del()
    await db('animals').where({ id: heatAnimal }).del()
  })

  it('409 when the farm has breeding switched off', async () => {
    await db('feature_flags')
      .where({ farm_id: DEFAULT_FARM_ID, key: 'breeding' })
      .update({ enabled: false })
    try {
      expect((await subscribe(adminToken())).status).toBe(409)
      expect(await db('push_subscriptions')).toHaveLength(0)
    } finally {
      await db('feature_flags')
        .where({ farm_id: DEFAULT_FARM_ID, key: 'breeding' })
        .update({ enabled: true })
    }
  })
})

describe('subscription follows the user current farm', () => {
  it('re-subscribing the same phone after entering another farm updates farm_id', async () => {
    const farmX = await seedFarm(db, 'ENTERX', 'Enter X')
    const farmY = await seedFarm(db, 'ENTERY', 'Enter Y')
    for (const f of [farmX, farmY]) {
      await db('feature_flags').insert({ farm_id: f, key: 'breeding', enabled: true })
    }
    // A super-admin enters farm X, then farm Y: same user id, same phone
    const superId = await seedFarmUser(db, farmX, { username: 'super_enter', password: 'x' })
    await subscribe(tokenForFarm(farmX, superId), ENDPOINT_A)
    await subscribe(tokenForFarm(farmY, superId), ENDPOINT_A)
    const rows = await db('push_subscriptions')
    expect(rows).toHaveLength(1)
    expect(rows[0].farm_id).toBe(farmY)
  })
})

describe('sendPush defence in depth', () => {
  const { sendPush } = require('../helpers/pushNotification')

  it('never calls an endpoint that is not a known push service', async () => {
    const result = await sendPush(
      { endpoint: 'https://169.254.169.254/x', p256dh: 'p', auth: 'a' },
      { title: 't' },
      { ttl: 60 }
    )
    expect(result.outcome).toBe('gone') // the caller deletes the row
    expect(webpush.sendNotification).not.toHaveBeenCalled()
  })

  it('sends to an allowed one, and to PUSH_ENDPOINT_HOSTS_EXTRA hosts', async () => {
    await sendPush({ endpoint: ENDPOINT_A, p256dh: 'p', auth: 'a' }, { title: 't' }, { ttl: 60 })
    process.env.PUSH_ENDPOINT_HOSTS_EXTRA = 'fakepush'
    try {
      await sendPush(
        { endpoint: 'https://fakepush:8443/push/1', p256dh: 'p', auth: 'a' },
        {},
        { ttl: 60 }
      )
    } finally {
      delete process.env.PUSH_ENDPOINT_HOSTS_EXTRA
    }
    expect(webpush.sendNotification).toHaveBeenCalledTimes(2)
  })

  it('the cron sender deletes a stored subscription with a bad endpoint', async () => {
    const { runBreedingAlerts } = require('../services/breedingAlertSender')
    const animal = randomUUID()
    await db('animals').insert({
      id: animal,
      farm_id: DEFAULT_FARM_ID,
      tag_number: 'BADEP',
      sex: 'female',
      status: 'active',
    })
    const stamp = new Date().toISOString()
    await db('breeding_events').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      animal_id: animal,
      event_type: 'ai_insemination',
      event_date: '2026-11-25T08:00:00.000Z',
      expected_next_heat: '2026-12-16',
      created_at: stamp,
      updated_at: stamp,
    })
    await db('push_subscriptions').insert({
      id: randomUUID(),
      user_id: ADMIN_ID,
      farm_id: DEFAULT_FARM_ID,
      endpoint: 'https://internal.example/x',
      endpoint_hash: 'bad'.padEnd(64, '0'),
      p256dh: 'p',
      auth: 'a',
      created_at: stamp,
    })
    try {
      await runBreedingAlerts(db, { now: new Date('2026-12-16T04:00:00Z') })
      expect(webpush.sendNotification).not.toHaveBeenCalled()
      expect(await db('push_subscriptions')).toHaveLength(0)
    } finally {
      await db('breeding_events').where({ animal_id: animal }).del()
      await db('animals').where({ id: animal }).del()
    }
  })
})
