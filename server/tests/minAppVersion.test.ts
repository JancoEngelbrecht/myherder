// Phase 35 slice 4: MIN_APP_VERSION refuses too-old builds on sync, with a 429 that
// leaves the device's queue untouched, and never refuses the live build itself.
const { randomUUID } = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { DEFAULT_FARM_ID, seedUsers } = require('./helpers/setup')
const { adminToken } = require('./helpers/tokens')
const { minAppVersion, isTooOld } = require('../helpers/appVersion')

const LIVE = '2026-12-29.1442-abc1234'
const OLDER = '2026-12-20.0800-0011223'
const NEWER = '2027-01-05.0900-ffeeddc'

let versionDir: string
let versionFile: string

function setLive(version: string | null) {
  if (version === null) {
    fs.rmSync(versionFile, { force: true })
    return
  }
  fs.writeFileSync(versionFile, JSON.stringify({ version }))
  // mtime must change for the cached value to be re-read
  const later = new Date(Date.now() + Math.floor(Math.random() * 100000))
  fs.utimesSync(versionFile, later, later)
}

function pull(headers: Record<string, string> = {}) {
  let req = request(app).get('/api/sync/pull').set('Authorization', adminToken())
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v)
  return req
}

function pushAnimal(headers: Record<string, string> = {}) {
  const id = randomUUID()
  let req = request(app).post('/api/sync/push').set('Authorization', adminToken())
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v)
  return {
    id,
    res: req.send({
      deviceId: randomUUID(),
      changes: [
        {
          entityType: 'animals',
          action: 'create',
          id,
          data: { tag_number: `MIN-${id.slice(0, 6)}`, sex: 'female', status: 'active' },
        },
      ],
    }),
  }
}

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
  versionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minver-'))
  versionFile = path.join(versionDir, 'version.json')
  process.env.APP_VERSION_FILE = versionFile
})

afterAll(async () => {
  delete process.env.APP_VERSION_FILE
  delete process.env.MIN_APP_VERSION
  fs.rmSync(versionDir, { recursive: true, force: true })
  await db.destroy()
})

beforeEach(async () => {
  setLive(LIVE)
  delete process.env.MIN_APP_VERSION
  await db('sync_log').del()
  await db('app_devices').del()
})

// ─── isTooOld / minAppVersion ───────────────────────────────────────────────

describe('isTooOld', () => {
  it.each([
    [OLDER, true],
    [LIVE, false],
    ['2026-12-29.1442-0000000', false], // same build time, other sha
    [NEWER, false],
    [undefined, true],
    ['', true],
    ['nonsense', true],
    ['2026-12-29', true],
  ])('%s → %s', (version, expected) => {
    expect(isTooOld(version, '2026-12-29.1442')).toBe(expected)
  })

  it('compares only the stamp of a full minimum', () => {
    expect(isTooOld('2026-12-29.1442-aaaaaaa', '2026-12-29.1442-zzzzzzz')).toBe(false)
  })
})

describe('minAppVersion', () => {
  let warn: jest.SpyInstance
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  it('is off when unset or empty', () => {
    expect(minAppVersion()).toBeNull()
    process.env.MIN_APP_VERSION = '  '
    expect(minAppVersion()).toBeNull()
  })

  it('returns the stamp when it is at or below the live build', () => {
    process.env.MIN_APP_VERSION = '2026-12-29.1442'
    expect(minAppVersion()).toBe('2026-12-29.1442')
    process.env.MIN_APP_VERSION = '2026-12-01.0000-abc'
    expect(minAppVersion()).toBe('2026-12-01.0000')
  })

  it('is off (with a warning) when higher than the live build', () => {
    process.env.MIN_APP_VERSION = '2027-01-01.0000'
    expect(minAppVersion()).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('higher than the live build'))
  })

  it('is off when the live build is unknown', () => {
    setLive(null)
    process.env.MIN_APP_VERSION = '2026-12-01.0000'
    expect(minAppVersion()).toBeNull()
  })

  it('is off when the value is not a build stamp', () => {
    process.env.MIN_APP_VERSION = 'yesterday'
    expect(minAppVersion()).toBeNull()
  })
})

// ─── Sync routes ────────────────────────────────────────────────────────────

describe('sync with MIN_APP_VERSION', () => {
  it('check off: an old or headerless app syncs as today', async () => {
    expect((await pull()).status).toBe(200)
    expect((await pull({ 'X-App-Version': OLDER })).status).toBe(200)
    const { res } = pushAnimal({ 'X-App-Version': OLDER })
    expect((await res).status).toBe(200)
  })

  describe('check on', () => {
    beforeEach(() => {
      process.env.MIN_APP_VERSION = '2026-12-29.1442'
    })

    it('refuses an older pull with 429 APP_UPDATE_REQUIRED', async () => {
      const res = await pull({ 'X-App-Version': OLDER })
      expect(res.status).toBe(429)
      expect(res.body).toMatchObject({
        code: 'APP_UPDATE_REQUIRED',
        min_version: '2026-12-29.1442',
      })
    })

    it('refuses a pull without a version or with a malformed one', async () => {
      expect((await pull()).status).toBe(429)
      expect((await pull({ 'X-App-Version': 'nogit' })).status).toBe(429)
    })

    it('allows the live and newer builds', async () => {
      expect((await pull({ 'X-App-Version': LIVE })).status).toBe(200)
      expect((await pull({ 'X-App-Version': NEWER })).status).toBe(200)
    })

    it('a refused push applies nothing and is logged as failed', async () => {
      const { id, res } = pushAnimal({ 'X-App-Version': OLDER })
      const r = await res
      expect(r.status).toBe(429)
      expect(r.body.code).toBe('APP_UPDATE_REQUIRED')
      expect(await db('animals').where('id', id).first()).toBeUndefined()
      const logs = await db('sync_log').where('farm_id', DEFAULT_FARM_ID)
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatchObject({
        action: 'push',
        status: 'failed',
        error_message: 'APP_UPDATE_REQUIRED',
      })
    })

    it('an allowed push still applies', async () => {
      const { id, res } = pushAnimal({ 'X-App-Version': LIVE })
      expect((await res).status).toBe(200)
      expect(await db('animals').where('id', id).first()).toBeDefined()
    })

    it('a refused device still shows up in the device list with its version', async () => {
      const deviceId = randomUUID()
      await pull({ 'X-App-Version': OLDER, 'X-Device-Id': deviceId })
      const row = await db('app_devices')
        .where({ farm_id: DEFAULT_FARM_ID, device_id: deviceId })
        .first()
      expect(row.app_version).toBe(OLDER)
    })

    it('never refuses the connectivity check', async () => {
      expect((await request(app).get('/api/sync/health')).status).toBe(200)
    })

    it('a minimum above the live build refuses nobody (lock-out guard)', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
      process.env.MIN_APP_VERSION = '2027-06-01.0000'
      expect((await pull({ 'X-App-Version': OLDER })).status).toBe(200)
      expect((await pull()).status).toBe(200)
      warn.mockRestore()
    })
  })
})
