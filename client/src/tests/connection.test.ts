// Connection state (Phase 26.1): online / weak / offline, the 2-minute weak hold,
// two-probe recovery, and "Sync now" that always tries. Real syncManager + fake
// IndexedDB; only the HTTP layer is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const responseInterceptors: Array<(err: unknown) => unknown> = []
vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    interceptors: {
      response: {
        use: vi.fn((_ok: unknown, fail: (err: unknown) => unknown) => {
          responseInterceptors.push(fail)
          return responseInterceptors.length - 1
        }),
        eject: vi.fn(),
      },
    },
  },
}))

let onLine = true
Object.defineProperty(navigator, 'onLine', { get: () => onLine, configurable: true })
if (!('serviceWorker' in navigator)) {
  Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
}

import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import {
  WEAK_HOLD_MS,
  checkConnection,
  connection,
  destroyListeners,
  enqueue,
  init,
  isOnline,
  pullChanges,
  sync,
} from '../services/syncManager'

const api = _api as unknown as MockedApi

const TIMEOUT = Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' })
const EMPTY_PULL = { data: { animals: [], syncedAt: '2026-12-17T10:00:00Z' } }

/** GET mock: health probes answer per `health`, pulls answer empty. */
function mockGet(health: () => Promise<unknown>) {
  api.get.mockImplementation((url: string) =>
    url === '/sync/health' ? health() : Promise.resolve(EMPTY_PULL)
  )
}
const healthCalls = () => api.get.mock.calls.filter(([url]) => url === '/sync/health')
const pullCalls = () => api.get.mock.calls.filter(([url]) => url === '/sync/pull')

/** Make the connection weak the way the app does: a pull without an answer. */
async function goWeak() {
  api.get.mockRejectedValueOnce(TIMEOUT)
  await expect(pullChanges()).rejects.toBe(TIMEOUT)
  api.get.mockClear() // count only what happens after
}

/** Fake only the app's timers: fake IndexedDB runs on setImmediate, which must stay real. */
const fakeTimers = () =>
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })

beforeEach(async () => {
  vi.clearAllMocks()
  onLine = true
  connection.value = 'online'
  localStorage.clear()
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

afterEach(() => {
  destroyListeners()
  vi.useRealTimers()
})

describe('connection state', () => {
  it('a request timeout with the device "connected" makes it weak, and weak counts as offline', async () => {
    await goWeak()
    expect(connection.value).toBe('weak')
    expect(isOnline.value).toBe(false)
  })

  it('no answer with the device offline makes it offline, not weak', async () => {
    onLine = false
    await goWeak()
    expect(connection.value).toBe('offline')
  })

  it('a pull has no fixed timeout (the stall guard decides, Phase 31); push keeps its own 60 s', async () => {
    api.get.mockResolvedValue(EMPTY_PULL)
    await pullChanges()
    expect(api.get).toHaveBeenCalledWith(
      '/sync/pull',
      expect.objectContaining({ timeout: 0, onDownloadProgress: expect.any(Function) })
    )
  })

  it('the offline event makes it offline; the online event brings it back and syncs', async () => {
    await init()
    window.dispatchEvent(new Event('offline'))
    expect(connection.value).toBe('offline')

    api.get.mockResolvedValue(EMPTY_PULL)
    window.dispatchEvent(new Event('online'))
    expect(connection.value).toBe('online')
    await vi.waitFor(() => expect(pullCalls()).toHaveLength(1))
  })

  it('the online event does not end a weak hold (the device was connected all along)', async () => {
    await init()
    await goWeak()
    window.dispatchEvent(new Event('online'))
    expect(connection.value).toBe('weak')
  })

  it('any request without an answer marks it weak (response interceptor); a cancelled one does not', async () => {
    await init()
    const fail = responseInterceptors.at(-1)!
    await expect(fail(TIMEOUT)).rejects.toBe(TIMEOUT)
    expect(connection.value).toBe('weak')

    connection.value = 'online'
    const cancelled = Object.assign(new Error('canceled'), {
      code: 'ERR_CANCELED',
      __CANCEL__: true,
    })
    await expect(fail(cancelled)).rejects.toBe(cancelled)
    expect(connection.value).toBe('online')
  })

  it('a slow report or export (noConnectionCheck) never marks it weak', async () => {
    await init()
    const fail = responseInterceptors.at(-1)!
    const slow = Object.assign(new Error('timeout of 15000ms exceeded'), {
      code: 'ECONNABORTED',
      config: { noConnectionCheck: true },
    })
    await expect(fail(slow)).rejects.toBe(slow)
    expect(connection.value).toBe('online')
  })
})

describe('recovery from weak', () => {
  it('nothing is tried during the 2-minute hold', async () => {
    fakeTimers()
    await init()
    await goWeak()
    mockGet(() => Promise.resolve({ data: { ok: true } }))

    await checkConnection()
    await vi.advanceTimersByTimeAsync(WEAK_HOLD_MS - 1000)

    expect(healthCalls()).toHaveLength(0)
    expect(connection.value).toBe('weak')
  })

  it('one good probe is not enough: still weak, hold starts again', async () => {
    fakeTimers()
    await init()
    await goWeak()
    let n = 0
    mockGet(() => (++n === 1 ? Promise.resolve({ data: { ok: true } }) : Promise.reject(TIMEOUT)))

    await vi.advanceTimersByTimeAsync(WEAK_HOLD_MS)

    expect(healthCalls()).toHaveLength(2)
    expect(connection.value).toBe('weak')
    expect(pullCalls()).toHaveLength(0)
  })

  it('two good probes in a row (4 s each) after the hold: online, then it syncs', async () => {
    fakeTimers()
    await init()
    await goWeak()
    mockGet(() => Promise.resolve({ data: { ok: true } }))

    await vi.advanceTimersByTimeAsync(WEAK_HOLD_MS)

    expect(healthCalls()).toHaveLength(2)
    expect(healthCalls()[0][1]).toEqual({ timeout: 4000 })
    expect(connection.value).toBe('online')
    await vi.waitFor(() => expect(pullCalls()).toHaveLength(1))
  })

  it('the 30 s poll only probes while weak: no automatic sync', async () => {
    fakeTimers()
    await init()
    await goWeak()
    mockGet(() => Promise.reject(TIMEOUT))

    // Past the hold: the probes run (and fail), but nothing syncs
    await vi.advanceTimersByTimeAsync(WEAK_HOLD_MS + 90_000)

    expect(healthCalls().length).toBeGreaterThan(0)
    expect(pullCalls()).toHaveLength(0)
    expect(api.post).not.toHaveBeenCalled()
    expect(connection.value).toBe('weak')
  })

  it('after logout nothing probes or syncs, not even when the hold ends', async () => {
    fakeTimers()
    await init()
    await goWeak()
    mockGet(() => Promise.resolve({ data: { ok: true } }))
    destroyListeners()

    await vi.advanceTimersByTimeAsync(WEAK_HOLD_MS + 60_000)
    await checkConnection()

    expect(healthCalls()).toHaveLength(0)
    expect(pullCalls()).toHaveLength(0)
  })
})

describe('weak state across a reload', () => {
  it('going weak is remembered; coming back online forgets it', async () => {
    await init()
    await goWeak()
    expect(Number(localStorage.getItem('weak_since'))).toBeGreaterThan(0)

    api.get.mockResolvedValue(EMPTY_PULL)
    await sync()
    expect(connection.value).toBe('online')
    expect(localStorage.getItem('weak_since')).toBeNull()
  })

  it('a reload within the hold starts weak; after the hold it starts online', async () => {
    localStorage.setItem('weak_since', String(Date.now() - 10_000))
    vi.resetModules()
    const fresh = await import('../services/syncManager')
    expect(fresh.connection.value).toBe('weak')

    localStorage.setItem('weak_since', String(Date.now() - WEAK_HOLD_MS - 1000))
    vi.resetModules()
    const later = await import('../services/syncManager')
    expect(later.connection.value).toBe('online')
  })
})

describe('a push without an answer', () => {
  it('skips the pull (it would only wait again) and keeps the change, marked as sent', async () => {
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 })
    api.post.mockRejectedValue(TIMEOUT)

    await sync()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(pullCalls()).toHaveLength(0)
    expect(connection.value).toBe('weak')
    const [entry] = await db.syncQueue.toArray()
    expect(entry).toMatchObject({ id: 'm-1', sent: true })
  })
})

describe('Sync now', () => {
  it('always tries while weak, and a sync that gets through makes it online', async () => {
    await goWeak()
    api.get.mockResolvedValue(EMPTY_PULL)

    await sync()

    expect(pullCalls().length).toBeGreaterThan(0)
    expect(connection.value).toBe('online')
  })

  it('a manual sync that fails again keeps it weak', async () => {
    await goWeak()
    api.get.mockRejectedValue(TIMEOUT)

    await sync()

    expect(connection.value).toBe('weak')
  })
})
