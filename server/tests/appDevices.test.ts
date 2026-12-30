const { randomUUID } = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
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
const { adminToken, workerToken, superAdminToken, SUPER_ADMIN_ID } = require('./helpers/tokens')
const { parseUserAgent } = require('../helpers/deviceLabel')
const { currentAppVersion, versionStatus } = require('../helpers/appVersion')

const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
const SAMSUNG =
  'Mozilla/5.0 (Linux; Android 13; SM-A515F) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Mobile Safari/537.36'
const WINDOWS_EDGE =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'
const MAC_SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

beforeEach(async () => {
  await db('app_devices').del()
  await db('sync_log').del()
})

function pull(headers: Record<string, string> = {}, query = '') {
  let req = request(app).get(`/api/sync/pull${query}`).set('Authorization', adminToken())
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v)
  return req
}

// An invalid change: the batch still answers 200 (per-change error), enough to record the device
function push(deviceId: string, headers: Record<string, string> = {}) {
  let req = request(app).post('/api/sync/push').set('Authorization', adminToken())
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v)
  return req.send({ deviceId, changes: [{ id: 'x', entityType: 'nope', action: 'create' }] })
}

const devices = () => db('app_devices').where('farm_id', DEFAULT_FARM_ID)

// ─── Recording ──────────────────────────────────────────────────────────────

describe('recording devices on sync', () => {
  it('a pull with headers creates a row and logs the real device id', async () => {
    const deviceId = randomUUID()
    const res = await pull(
      {
        'X-App-Version': '2026-12-29.1442-abc1234',
        'X-Device-Id': deviceId,
        'X-App-Installed': '1',
        'User-Agent': ANDROID_CHROME,
      },
      `?deviceId=${deviceId}`
    )
    expect(res.status).toBe(200)

    const rows = await devices()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      user_id: ADMIN_ID,
      device_id: deviceId,
      app_version: '2026-12-29.1442-abc1234',
      platform: 'Android 14',
      browser: 'Chrome 131',
    })
    expect(Boolean(rows[0].installed)).toBe(true)

    const log = await db('sync_log').where('action', 'pull')
    expect(log.map((r) => r.device_id)).toEqual([deviceId])
  })

  it('a pull with only the header logs that id, not unknown', async () => {
    const deviceId = randomUUID()
    await pull({ 'X-Device-Id': deviceId })
    const log = await db('sync_log').where('action', 'pull')
    expect(log[0].device_id).toBe(deviceId)
  })

  it('a second pull within 5 minutes does not write', async () => {
    const headers = { 'X-App-Version': 'v1', 'X-Device-Id': randomUUID() }
    await pull(headers)
    // Seen a minute ago, with a marker a write would overwrite
    const recent = new Date(Date.now() - 60_000).toISOString()
    await devices().update({ last_seen_at: recent, platform: 'MARKER' })
    await pull(headers)
    const [row] = await devices()
    expect(row.last_seen_at).toBe(recent)
    expect(row.platform).toBe('MARKER')
  })

  it('a version change writes at once', async () => {
    const deviceId = randomUUID()
    await pull({ 'X-App-Version': 'v1', 'X-Device-Id': deviceId })
    await pull({ 'X-App-Version': 'v2', 'X-Device-Id': deviceId })
    const rows = await devices()
    expect(rows).toHaveLength(1)
    expect(rows[0].app_version).toBe('v2')
  })

  it('an old app pull (no headers) makes a legacy row with no version', async () => {
    await pull({ 'User-Agent': IPHONE_SAFARI })
    const rows = await devices()
    expect(rows).toHaveLength(1)
    expect(rows[0].device_id).toMatch(/^legacy-[0-9a-f]{16}$/)
    expect(rows[0].app_version).toBeNull()
    expect(rows[0].platform).toBe('iPhone')
    const log = await db('sync_log').where('action', 'pull')
    expect(log[0].device_id).toBe('unknown')
  })

  it('a headerless push with a known body deviceId keeps the stored version', async () => {
    const deviceId = randomUUID()
    await pull({ 'X-App-Version': 'v1', 'X-Device-Id': deviceId, 'X-App-Installed': '1' })
    const old = new Date(Date.now() - 10 * 60_000).toISOString()
    await devices().update({ last_seen_at: old })

    // The service worker's background push sends no version header
    const res = await push(deviceId)
    expect(res.status).toBe(200)
    const rows = await devices()
    expect(rows).toHaveLength(1)
    expect(rows[0].app_version).toBe('v1')
    expect(Boolean(rows[0].installed)).toBe(true)
    expect(rows[0].last_seen_at > old).toBe(true)
  })

  it('ignores a device id header that is not a uuid', async () => {
    const bodyId = randomUUID()
    await push(bodyId, { 'X-Device-Id': 'not-a-uuid', 'X-App-Version': 'v1' })
    const rows = await devices()
    expect(rows.map((r) => r.device_id)).toEqual([bodyId])
  })

  it('a failed device write never fails the sync', async () => {
    await db.schema.renameTable('app_devices', 'app_devices_moved')
    try {
      const res = await pull({ 'X-App-Version': 'v1', 'X-Device-Id': randomUUID() })
      expect(res.status).toBe(200)
      const pushed = await push(randomUUID(), { 'X-App-Version': 'v1' })
      expect(pushed.status).toBe(200)
    } finally {
      await db.schema.renameTable('app_devices_moved', 'app_devices')
    }
  })
})

// ─── Helpers ────────────────────────────────────────────────────────────────

describe('versionStatus', () => {
  it.each([
    [null, 'v2', 'old'],
    [undefined, null, 'old'],
    ['v1', null, 'unknown'],
    ['v2', 'v2', 'current'],
    ['2026-12-28.0900-aaaaaaa', '2026-12-29.1442-bbbbbbb', 'behind'],
    ['2026-12-30.0900-ccccccc', '2026-12-29.1442-bbbbbbb', 'behind'],
  ])('%s against %s is %s', (version, current, expected) => {
    expect(versionStatus(version, current)).toBe(expected)
  })
})

describe('currentAppVersion', () => {
  it('reads version.json, and null when the file is missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appver-'))
    const file = path.join(dir, 'version.json')
    expect(currentAppVersion(file)).toBeNull()
    fs.writeFileSync(file, JSON.stringify({ version: '2026-12-29.1442-abc1234' }))
    expect(currentAppVersion(file)).toBe('2026-12-29.1442-abc1234')
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('parseUserAgent', () => {
  it.each([
    [ANDROID_CHROME, 'Android 14', 'Chrome 131'],
    [IPHONE_SAFARI, 'iPhone', 'Safari 17'],
    [SAMSUNG, 'Android 13', 'Samsung Internet 23'],
    [WINDOWS_EDGE, 'Windows', 'Edge 131'],
    [MAC_SAFARI, 'Mac', 'Safari 17'],
    ['', null, null],
    [undefined, null, null],
  ])('%s', (ua, platform, browser) => {
    expect(parseUserAgent(ua)).toEqual({ platform, browser })
  })
})

// ─── Lists (Slice 2) ────────────────────────────────────────────────────────

describe('device lists', () => {
  const CURRENT = '2026-12-29.1442-bbbbbbb'
  let versionDir: string
  let otherFarmId: string
  let otherAdminId: string
  let goneUserId: string

  async function device(overrides: Record<string, unknown>) {
    const now = new Date().toISOString()
    await db('app_devices').insert({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      user_id: ADMIN_ID,
      device_id: randomUUID(),
      app_version: CURRENT,
      platform: 'Android 14',
      browser: 'Chrome 131',
      installed: true,
      first_seen_at: now,
      last_seen_at: now,
      ...overrides,
    })
  }

  beforeAll(async () => {
    versionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'appver-'))
    const file = path.join(versionDir, 'version.json')
    fs.writeFileSync(file, JSON.stringify({ version: CURRENT }))
    process.env.APP_VERSION_FILE = file
    otherFarmId = await seedFarm(db, 'OTHER', 'Other Farm')
    otherAdminId = await seedFarmUser(db, otherFarmId, { username: 'other_admin' })
    goneUserId = await seedFarmUser(db, DEFAULT_FARM_ID, { username: 'gone', role: 'worker' })
    await db('users').where('id', goneUserId).update({ deleted_at: new Date().toISOString() })
    await db('users').insert({
      id: SUPER_ADMIN_ID,
      farm_id: DEFAULT_FARM_ID,
      username: 'super_admin',
      full_name: 'Super Admin',
      role: 'super_admin',
      permissions: '[]',
      language: 'en',
      is_active: true,
      failed_attempts: 0,
      token_version: 0,
    })
  })

  afterAll(() => {
    delete process.env.APP_VERSION_FILE
    fs.rmSync(versionDir, { recursive: true, force: true })
  })

  it("GET /api/users/devices lists this farm's devices with their status", async () => {
    await device({ device_id: 'a1111111-1111-4111-8111-111111111111' })
    await device({ user_id: WORKER_ID, app_version: '2026-12-01.0900-aaaaaaa' })
    await device({ user_id: WORKER_ID, app_version: null, device_id: 'legacy-0000000000000001' })
    await device({ farm_id: otherFarmId, user_id: otherAdminId })
    await device({ user_id: goneUserId })

    const res = await request(app).get('/api/users/devices').set('Authorization', adminToken())
    expect(res.status).toBe(200)
    expect(res.body.current_version).toBe(CURRENT)
    // Other farm and the deleted user are left out
    expect(res.body.devices).toHaveLength(3)
    expect(res.body.devices.every((d) => d.user_id !== otherAdminId)).toBe(true)
    expect(res.body.devices.every((d) => d.user_id !== goneUserId)).toBe(true)
    const statuses = res.body.devices.map((d) => d.status).sort()
    expect(statuses).toEqual(['behind', 'current', 'old'])
    const mine = res.body.devices.find((d) => d.user_id === ADMIN_ID)
    expect(mine).toMatchObject({ installed: true, platform: 'Android 14', browser: 'Chrome 131' })
    expect(mine).toHaveProperty('first_seen_at')
    expect(mine).toHaveProperty('last_seen_at')
  })

  it('hides a legacy row once the same user has a tracked device seen later', async () => {
    const earlier = new Date(Date.now() - 3600_000).toISOString()
    const later = new Date().toISOString()
    await device({ device_id: 'legacy-0000000000000002', app_version: null, last_seen_at: earlier })
    await device({ last_seen_at: later })
    // A worker whose legacy row is newer than the tracked one keeps it
    await device({ user_id: WORKER_ID, last_seen_at: earlier })
    await device({
      user_id: WORKER_ID,
      device_id: 'legacy-0000000000000003',
      app_version: null,
      last_seen_at: later,
    })

    const res = await request(app).get('/api/users/devices').set('Authorization', adminToken())
    const ids = res.body.devices.map((d) => d.device_id)
    expect(ids).not.toContain('legacy-0000000000000002')
    expect(ids).toContain('legacy-0000000000000003')
    expect(res.body.devices).toHaveLength(3)
  })

  it('a worker gets 403 on the farm list', async () => {
    const res = await request(app).get('/api/users/devices').set('Authorization', workerToken())
    expect(res.status).toBe(403)
  })

  it('super admin lists devices across farms, filtered by status', async () => {
    await device({ app_version: '2026-12-01.0900-aaaaaaa' })
    await device({ farm_id: otherFarmId, user_id: otherAdminId, app_version: 'older' })
    await device({ farm_id: otherFarmId, user_id: otherAdminId })

    const res = await request(app)
      .get('/api/system/devices?status=behind')
      .set('Authorization', superAdminToken())
    expect(res.status).toBe(200)
    expect(res.body.devices).toHaveLength(2)
    expect(res.body.devices.every((d) => d.status === 'behind')).toBe(true)
    const other = res.body.devices.find((d) => d.farm_id === otherFarmId)
    expect(other).toMatchObject({ farm_name: 'Other Farm', username: 'other_admin' })

    const one = await request(app)
      .get(`/api/system/devices?farm_id=${otherFarmId}`)
      .set('Authorization', superAdminToken())
    expect(one.body.devices).toHaveLength(2)
  })

  it('status=stale lists behind and old devices, not current ones', async () => {
    await device({})
    await device({ app_version: '2026-12-01.0900-aaaaaaa' })
    await device({ app_version: null })

    const res = await request(app)
      .get('/api/system/devices?status=stale')
      .set('Authorization', superAdminToken())
    expect(res.status).toBe(200)
    expect(res.body.devices.map((d) => d.status).sort()).toEqual(['behind', 'old'])
  })

  it('an old device seen long ago still shows behind 500 newer up-to-date ones', async () => {
    const now = Date.now()
    const rows = Array.from({ length: 501 }, (_, i) => ({
      id: randomUUID(),
      farm_id: DEFAULT_FARM_ID,
      user_id: ADMIN_ID,
      device_id: randomUUID(),
      app_version: CURRENT,
      platform: 'Android 14',
      browser: 'Chrome 131',
      installed: true,
      first_seen_at: new Date(now - i * 1000).toISOString(),
      last_seen_at: new Date(now - i * 1000).toISOString(),
    }))
    for (let i = 0; i < rows.length; i += 100) {
      await db('app_devices').insert(rows.slice(i, i + 100))
    }
    const weeksAgo = new Date(now - 21 * 86400000).toISOString()
    await device({
      app_version: '2026-12-01.0900-aaaaaaa',
      first_seen_at: weeksAgo,
      last_seen_at: weeksAgo,
    })

    const res = await request(app)
      .get('/api/system/devices?status=stale')
      .set('Authorization', superAdminToken())
    expect(res.body.devices).toHaveLength(1)
    expect(res.body.devices[0]).toMatchObject({ status: 'behind', last_seen_at: weeksAgo })
  })

  it('status=stale still hides a legacy row once the user has a later tracked device', async () => {
    const earlier = new Date(Date.now() - 60000).toISOString()
    await device({
      device_id: 'legacy-0123456789abcdef',
      app_version: null,
      first_seen_at: earlier,
      last_seen_at: earlier,
    })
    await device({})

    const res = await request(app)
      .get('/api/system/devices?status=stale')
      .set('Authorization', superAdminToken())
    expect(res.body.devices).toHaveLength(0)
  })

  it('rejects an unknown status filter', async () => {
    const res = await request(app)
      .get('/api/system/devices?status=ahead')
      .set('Authorization', superAdminToken())
    expect(res.status).toBe(400)
  })

  it('a farm admin gets 403 on the cross-farm list', async () => {
    const res = await request(app).get('/api/system/devices').set('Authorization', adminToken())
    expect(res.status).toBe(403)
    const other = await request(app)
      .get('/api/system/devices')
      .set('Authorization', tokenForFarm(otherFarmId, otherAdminId))
    expect(other.status).toBe(403)
  })
})
