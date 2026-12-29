// Phase 20D Slice 2: the farm's breeding alert rules
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const {
  seedUsers,
  seedFarm,
  seedFarmUser,
  tokenForFarm,
  DEFAULT_FARM_ID,
} = require('./helpers/setup')
const { adminToken, workerToken, workerTokenWith } = require('./helpers/tokens')
const { defaultSettings } = require('../services/breedingAlertSettings')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

beforeEach(() => db('breeding_alert_settings').del())

const get = (token = adminToken()) =>
  request(app).get('/api/breeding-alerts/settings').set('Authorization', token)
const put = (body, token = adminToken()) =>
  request(app).put('/api/breeding-alerts/settings').set('Authorization', token).send(body)

describe('GET /api/breeding-alerts/settings', () => {
  it('a farm that never saved gets the defaults', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.body).toEqual(defaultSettings())
    expect(res.body.send_times).toEqual(['06:00'])
    expect(res.body.send_days).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(Object.keys(res.body.types)).toEqual([
      'heat',
      'preg_check',
      'dry_off',
      'calving',
      'overdue',
      'heifer_ready',
    ])
  })

  it('late heifers are off by default, every other type on', async () => {
    const { types } = (await get()).body
    expect(types.heifer_ready.enabled).toBe(false)
    for (const type of ['heat', 'preg_check', 'dry_off', 'calving', 'overdue']) {
      expect(types[type].enabled).toBe(true)
    }
  })

  it('a worker with can_log_breeding can read, one without cannot', async () => {
    expect((await get(workerToken())).status).toBe(200)
    expect((await get(await workerTokenWith(['can_record_milk']))).status).toBe(403)
  })
})

describe('PUT /api/breeding-alerts/settings', () => {
  const valid = () => ({
    ...defaultSettings(),
    send_times: ['16:30', '06:00'],
    send_days: [5, 1, 3],
    enabled: false,
  })

  it('persists, sorts times and days, and the next GET returns them', async () => {
    const body = valid()
    body.types.heat = { enabled: false, days_ahead: 2 }
    const res = await put(body)
    expect(res.status).toBe(200)
    const read = (await get()).body
    expect(read.enabled).toBe(false)
    expect(read.send_times).toEqual(['06:00', '16:30'])
    expect(read.send_days).toEqual([1, 3, 5])
    expect(read.types.heat).toEqual({ enabled: false, days_ahead: 2 })
  })

  it('saving twice keeps one row', async () => {
    await put(valid())
    await put({ ...valid(), enabled: true })
    expect(await db('breeding_alert_settings').where({ farm_id: DEFAULT_FARM_ID })).toHaveLength(1)
  })

  it.each([
    ['an invalid time', { send_times: ['25:00'] }],
    ['a time not in 15-minute steps', { send_times: ['06:10'] }],
    ['no send times', { send_times: [] }],
    ['five send times', { send_times: ['01:00', '02:00', '03:00', '04:00', '05:00'] }],
    ['a duplicate time', { send_times: ['06:00', '06:00'] }],
    ['a day outside 1-7', { send_days: [0, 1] }],
    ['no send days', { send_days: [] }],
  ])('400 for %s', async (_name, patch) => {
    const res = await put({ ...valid(), ...patch })
    expect(res.status).toBe(400)
  })

  it('400 for days_ahead outside 0-30 and for an unknown alert type', async () => {
    const tooFar = valid()
    tooFar.types.calving.days_ahead = 31
    expect((await put(tooFar)).status).toBe(400)
    const unknown = valid()
    unknown.types.mystery = { enabled: true, days_ahead: 1 }
    expect((await put(unknown)).status).toBe(400)
  })

  it('a worker cannot change the rules', async () => {
    expect((await put(valid(), workerToken())).status).toBe(403)
    expect(await db('breeding_alert_settings')).toHaveLength(0)
  })

  it('is audited', async () => {
    await put(valid())
    const entry = await db('audit_log')
      .where({ entity_type: 'setting', entity_id: 'breeding_alert_settings' })
      .first()
    expect(entry).toBeTruthy()
  })
})

describe('tenant isolation', () => {
  it('one farm’s rules never show on another farm, and a new farm gets defaults', async () => {
    await put({ ...defaultSettings(), enabled: false })
    const farmB = await seedFarm(db, 'ALRTB', 'Alert B')
    const adminB = await seedFarmUser(db, farmB, { username: 'alert_b', password: 'x' })
    const res = await get(tokenForFarm(farmB, adminB))
    expect(res.body).toEqual(defaultSettings())
    expect(res.body.enabled).toBe(true)
  })
})

describe('migration 053: late heifers switched off', () => {
  const migration = require('../migrations/053_late_heifers_off')

  it('switches heifer_ready off on a farm that saved it on, leaves the rest', async () => {
    const saved = defaultSettings()
    saved.types.heifer_ready.enabled = true
    saved.types.heat = { enabled: false, days_ahead: 3 }
    await put(saved)
    await migration.up(db)
    await migration.up(db) // safe to run twice
    const { types } = (await get()).body
    expect(types.heifer_ready.enabled).toBe(false)
    expect(types.heat).toEqual({ enabled: false, days_ahead: 3 })
    expect(types.calving.enabled).toBe(true)
  })
})
