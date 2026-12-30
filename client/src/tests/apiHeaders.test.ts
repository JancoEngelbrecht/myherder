// Phase 35: every request says which app version and device it comes from. The header
// code must never stop a request (safety rule 1).
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import api, { resetDeviceIdCache } from '../services/api'
import db, { closeDb, ensureDeviceId, initDb } from '../db/indexedDB'

vi.mock('../stores/auth', () => ({ useAuthStore: () => ({ refreshToken: vi.fn() }) }))

let sent: any[] = []

/** Answer every request with 200 and keep the headers it went out with. */
function capture() {
  api.defaults.adapter = async (config: any) => {
    sent.push({ ...(config.headers.toJSON?.() ?? config.headers) })
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config }
  }
}

/** Wait for the background id load the last request started (it shares this one). */
async function idLoaded() {
  await ensureDeviceId()
  await flushPromises()
}

describe('api: app version and device headers', () => {
  const realAdapter = api.defaults.adapter

  beforeEach(async () => {
    sent = []
    resetDeviceIdCache()
    localStorage.setItem('auth_token', 'tok')
    await initDb('farm-a')
    capture()
  })

  afterEach(async () => {
    api.defaults.adapter = realAdapter
    vi.restoreAllMocks()
    localStorage.removeItem('auth_token')
    await closeDb()
  })

  it('sends the version and installed flag, and the device id once it is loaded', async () => {
    const deviceId = await ensureDeviceId()

    await api.get('/animals')
    expect(sent[0]['X-App-Version']).toBe(__APP_VERSION__)
    expect(sent[0]['X-App-Installed']).toBe('0')
    // Not waited for: the first request goes out without it
    expect(sent[0]['X-Device-Id']).toBeUndefined()

    await idLoaded()
    await api.get('/animals')
    expect(sent[1]['X-Device-Id']).toBe(deviceId)
    expect(sent[1].Authorization).toBe('Bearer tok')
  })

  it('says installed when running as a home-screen app', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    await api.get('/animals')
    expect(sent[0]['X-App-Installed']).toBe('1')
    vi.unstubAllGlobals()
  })

  it('reloads the device id after a switch to another farm database', async () => {
    const idA = await ensureDeviceId()
    await api.get('/animals')
    await idLoaded()
    await api.get('/animals')
    expect(sent[1]['X-Device-Id']).toBe(idA)

    await initDb('farm-b')
    const idB = await ensureDeviceId()
    expect(idB).not.toBe(idA)
    await api.get('/animals')
    expect(sent[2]['X-Device-Id']).toBeUndefined()
    await idLoaded()
    await api.get('/animals')
    expect(sent[3]['X-Device-Id']).toBe(idB)
  })

  it('never opens a closed database to read the id', async () => {
    await closeDb()
    await api.get('/auth/me')
    await flushPromises()
    expect(db.isOpen()).toBe(false)
    expect(sent[0]['X-Device-Id']).toBeUndefined()
  })

  // Safety rule 1
  it('when the header code throws, the request still goes out with its token and no app headers', async () => {
    vi.stubGlobal('matchMedia', () => {
      throw new Error('matchMedia broke')
    })
    await api.get('/animals')
    vi.unstubAllGlobals()

    expect(sent).toHaveLength(1)
    expect(sent[0].Authorization).toBe('Bearer tok')
    expect(sent[0]['X-App-Version']).toBeUndefined()
    expect(sent[0]['X-Device-Id']).toBeUndefined()
    expect(sent[0]['X-App-Installed']).toBeUndefined()
  })

  it('a device id read that fails leaves the id out and the request goes out', async () => {
    const table = Object.getPrototypeOf(db.syncMeta)
    vi.spyOn(table, 'get').mockRejectedValue(new Error('IndexedDB broke'))

    await api.get('/animals')
    await flushPromises()
    await api.get('/animals')

    expect(sent).toHaveLength(2)
    expect(sent[1].Authorization).toBe('Bearer tok')
    expect(sent[1]['X-App-Version']).toBe(__APP_VERSION__)
    expect(sent[1]['X-Device-Id']).toBeUndefined()
  })
})
