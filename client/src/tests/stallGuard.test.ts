// Phase 31: a pull gives up only when it stops making progress (first answer 60 s, no bytes
// for 30 s, whole pull 20 min), so a big first download on a slow link can finish.
// The guard on its own, then inside pullChanges with real IndexedDB and a mocked API.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db, { initDb } from '../db/indexedDB'
import {
  connection,
  destroyListeners,
  initialSync,
  isSyncing,
  lastSyncTime,
  pullChanges,
  sync,
} from '../services/syncManager'
import { startStallGuard } from '../services/stallGuard'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const SECOND = 1000
const LIMITS = { firstMs: 60 * SECOND, stallMs: 30 * SECOND, totalMs: 20 * 60 * SECOND }

// Only the timers the guard uses: fake-indexeddb must keep running on its own
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

afterEach(() => {
  destroyListeners()
  vi.useRealTimers()
})

describe('stall guard', () => {
  beforeEach(fakeTimers)

  it('keeps going while bytes arrive, however long that takes (up to the total)', async () => {
    const guard = startStallGuard(LIMITS)
    for (let i = 0; i < 50; i++) {
      await vi.advanceTimersByTimeAsync(20 * SECOND)
      guard.onProgress()
    }
    expect(guard.signal.aborted).toBe(false)
    guard.done()
  })

  it('gives up when nothing arrives for 30 s after the last bytes', async () => {
    const guard = startStallGuard(LIMITS)
    await vi.advanceTimersByTimeAsync(10 * SECOND)
    guard.onProgress()
    await vi.advanceTimersByTimeAsync(29 * SECOND)
    expect(guard.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1 * SECOND)
    expect(guard.signal.aborted).toBe(true)
    expect(guard.stalled()).toBe(true)
  })

  it('counts the stall from the last bytes, not from the first', async () => {
    const guard = startStallGuard(LIMITS)
    guard.onProgress()
    await vi.advanceTimersByTimeAsync(25 * SECOND)
    guard.onProgress()
    await vi.advanceTimersByTimeAsync(25 * SECOND)
    expect(guard.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(5 * SECOND)
    expect(guard.signal.aborted).toBe(true)
  })

  it('gives up when the first answer takes 60 s', async () => {
    const guard = startStallGuard(LIMITS)
    await vi.advanceTimersByTimeAsync(59 * SECOND)
    expect(guard.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1 * SECOND)
    expect(guard.signal.aborted).toBe(true)
    expect(guard.stalled()).toBe(true)
  })

  it('gives up at 20 minutes even while bytes still trickle in', async () => {
    const guard = startStallGuard(LIMITS)
    for (let i = 0; i < 59; i++) {
      await vi.advanceTimersByTimeAsync(20 * SECOND)
      guard.onProgress()
    }
    expect(guard.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(20 * SECOND)
    expect(guard.signal.aborted).toBe(true)
    expect(guard.stalled()).toBe(true)
  })

  it('passes the parent’s abort on, and that is not a stall', async () => {
    const parent = new AbortController()
    const guard = startStallGuard({ ...LIMITS, parent: parent.signal })
    parent.abort()
    expect(guard.signal.aborted).toBe(true)
    expect(guard.stalled()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is cancelled at once when the parent was already aborted', () => {
    const parent = new AbortController()
    parent.abort()
    const guard = startStallGuard({ ...LIMITS, parent: parent.signal })
    expect(guard.signal.aborted).toBe(true)
    expect(guard.stalled()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves no timer and no link to the parent once done', async () => {
    const parent = new AbortController()
    const guard = startStallGuard({ ...LIMITS, parent: parent.signal })
    guard.onProgress()
    guard.done()
    expect(vi.getTimerCount()).toBe(0)
    parent.abort()
    await vi.advanceTimersByTimeAsync(30 * 60 * SECOND)
    expect(guard.signal.aborted).toBe(false)
  })
})

// ── Inside pullChanges ───────────────────────────────────────────

const cow = (id: string) => ({ id, tag_number: id, updated_at: '2026-12-20T05:00:00.000Z' })
const answer = (ids: string[]) => ({
  data: { animals: ids.map(cow), deleted: [], syncedAt: '2026-12-20T06:00:00.000Z' },
})
const cancelled = () =>
  Object.assign(new Error('canceled'), { __CANCEL__: true, code: 'ERR_CANCELED' })

/** A pull that answers when told to, like axios: cancelled through its signal, reports progress. */
function download() {
  const seen: { config: any }[] = []
  let reply!: (value: unknown) => void
  const call = (_url: string, config: any) =>
    new Promise((resolve, reject) => {
      seen.push({ config })
      reply = resolve
      config.signal.addEventListener('abort', () => reject(cancelled()))
    })
  const latest = () => seen[seen.length - 1].config
  return {
    call,
    seen,
    reply: (value: unknown) => reply(value),
    signal: () => latest().signal as AbortSignal,
    bytes: () => latest().onDownloadProgress({ loaded: 1 }),
  }
}

const tags = async () => (await db.animals.toArray()).map((a: any) => a.id).sort()
const lastPull = async () => (await db.syncMeta.get('lastPullTimestamp'))?.value

describe('a pull with the stall guard', () => {
  beforeEach(async () => {
    api.get.mockReset()
    for (const farm of ['farm-a', 'farm-b']) {
      await initDb(farm)
      for (const t of db.tables) await t.clear()
    }
    connection.value = 'online'
    isSyncing.value = false
    lastSyncTime.value = null
    await initDb('farm-a')
    fakeTimers()
  })

  it('has no fixed timeout: it reports progress to the guard instead', async () => {
    const dl = download()
    api.get.mockImplementationOnce(dl.call)
    const pulling = pullChanges(true)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    expect(dl.seen[0].config.timeout).toBe(0)
    expect(typeof dl.seen[0].config.onDownloadProgress).toBe('function')
    dl.reply(answer([]))
    await pulling
  })

  it('finishes a download that keeps sending bytes for five minutes', async () => {
    const dl = download()
    api.get.mockImplementationOnce(dl.call)
    const pulling = pullChanges(true)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    for (let i = 0; i < 15; i++) {
      await vi.advanceTimersByTimeAsync(20 * SECOND)
      dl.bytes()
    }
    expect(dl.signal().aborted).toBe(false)
    dl.reply(answer(['cow-a']))
    await pulling

    expect(await tags()).toEqual(['cow-a'])
    expect(await lastPull()).toBe('2026-12-20T06:00:00.000Z')
    expect(connection.value).toBe('online')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('counts 30 s without bytes as no answer: weak signal, not “the farm was left”', async () => {
    const dl = download()
    api.get.mockImplementationOnce(dl.call)
    const pulling = pullChanges(true)
    const failure = pulling.catch((err) => err)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    await vi.advanceTimersByTimeAsync(10 * SECOND)
    dl.bytes()
    await vi.advanceTimersByTimeAsync(30 * SECOND)

    const err = await failure
    expect(err.name).not.toBe('FarmLeftError')
    expect(err.code).toBe('ECONNABORTED')
    expect(connection.value).toBe('weak')
    expect(await lastPull()).toBeUndefined()
  })

  it('counts no first answer in 60 s as no answer', async () => {
    const dl = download()
    api.get.mockImplementationOnce(dl.call)
    const failure = pullChanges(true).catch((err) => err)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    await vi.advanceTimersByTimeAsync(59 * SECOND)
    expect(connection.value).toBe('online')
    await vi.advanceTimersByTimeAsync(1 * SECOND)

    expect((await failure).code).toBe('ECONNABORTED')
    expect(connection.value).toBe('weak')
  })

  it('counts 20 minutes as no answer even while bytes still trickle in', async () => {
    const dl = download()
    api.get.mockImplementationOnce(dl.call)
    const failure = pullChanges(true).catch((err) => err)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    for (let i = 0; i < 59; i++) {
      await vi.advanceTimersByTimeAsync(20 * SECOND)
      dl.bytes()
    }
    expect(connection.value).toBe('online')
    await vi.advanceTimersByTimeAsync(20 * SECOND)

    expect((await failure).code).toBe('ECONNABORTED')
    expect(connection.value).toBe('weak')
  })

  it('also guards an incremental pull', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-01T00:00:00.000Z' })
    const dl = download()
    api.get.mockImplementationOnce(dl.call)
    const failure = pullChanges().catch((err) => err)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    expect(dl.seen[0].config.params.since).toBe('2026-12-01T00:00:00.000Z')
    await vi.advanceTimersByTimeAsync(60 * SECOND)

    expect((await failure).code).toBe('ECONNABORTED')
  })

  it('a farm switch during the pull is “the farm was left”, nothing is written, no timer is left', async () => {
    const baseline = vi.getTimerCount()
    const dl = download()
    api.get.mockImplementationOnce(dl.call)
    const syncing = sync()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    await initDb('farm-b')
    await vi.advanceTimersByTimeAsync(60 * SECOND) // the old request runs out
    await syncing

    expect(connection.value).toBe('online')
    expect(await tags()).toEqual([])
    expect(await lastPull()).toBeUndefined()
    expect(vi.getTimerCount()).toBe(baseline)
  })

  it('an old pull’s timer never cancels the next pull', async () => {
    const old = download()
    api.get.mockImplementationOnce(old.call)
    const oldSync = sync()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    await vi.advanceTimersByTimeAsync(1 * SECOND)

    // The farm changes: the old request is cancelled, the new farm downloads at once
    await initDb('farm-b')
    const next = download()
    api.get.mockImplementationOnce(next.call)
    const opening = initialSync()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    await oldSync
    expect(old.signal().aborted).toBe(true)

    // Where the old pull's 60 s would have run out, the new pull is still going
    await vi.advanceTimersByTimeAsync(59.5 * SECOND)
    expect(next.signal().aborted).toBe(false)
    next.reply(answer(['cow-b']))
    await opening

    expect(await tags()).toEqual(['cow-b'])
    expect(connection.value).toBe('online')
  })
})
