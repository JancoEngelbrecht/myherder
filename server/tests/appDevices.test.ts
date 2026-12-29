const { randomUUID } = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { ADMIN_ID, DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')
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
