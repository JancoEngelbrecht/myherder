// Phase 26.4: a sync that was started for one farm (or login) never writes into the farm
// that is open when its answer arrives, and the open farm gets its own download. Real
// IndexedDB and sync queue, only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db, { initDb } from '../db/indexedDB'
import {
  connection,
  destroyListeners,
  init,
  initialSync,
  isSyncing,
  lastSyncTime,
  sync,
} from '../services/syncManager'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const cow = (id: string) => ({ id, tag_number: id, updated_at: '2026-12-20T05:00:00.000Z' })
const pull = (ids: string[], syncedAt = '2026-12-20T06:00:00.000Z') => ({
  data: { animals: ids.map(cow), deleted: [], syncedAt },
})

/** A request that answers when told to, or is cancelled through its signal like axios does. */
function heldRequest() {
  let answer!: (value: unknown) => void
  const call = (_url: string, a: any, b?: any) =>
    new Promise((resolve, reject) => {
      answer = resolve
      const signal = (b ?? a)?.signal as AbortSignal | undefined
      signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('canceled'), { __CANCEL__: true, code: 'ERR_CANCELED' }))
      )
    })
  return { call, answer: (value: unknown) => answer(value) }
}

const tags = async () => (await db.animals.toArray()).map((a: any) => a.id).sort()
const lastPull = async () => (await db.syncMeta.get('lastPullTimestamp'))?.value

beforeEach(async () => {
  for (const fn of [api.get, api.post]) fn.mockReset()
  for (const farm of ['farm-a', 'farm-b']) {
    await initDb(farm)
    for (const t of db.tables) await t.clear()
  }
  connection.value = 'online'
  isSyncing.value = false
  lastSyncTime.value = null
  await initDb('farm-a')
})

afterEach(() => {
  destroyListeners()
  vi.useRealTimers()
})

describe('switching farms while a download runs', () => {
  it('throws the old farm’s answer away', async () => {
    const held = heldRequest()
    api.get.mockImplementationOnce(held.call)
    const syncing = sync()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))

    await initDb('farm-b')
    held.answer(pull(['cow-of-a']))
    await syncing

    expect(await tags()).toEqual([])
    expect(await lastPull()).toBeUndefined()
    expect(lastSyncTime.value).toBeNull()
    expect(connection.value).toBe('online')
  })

  it('stops between two tables when the farm is left while the answer is stored', async () => {
    const answer = pull(['cow-of-a'])
    // Read after the animals were stored: the farm is left at that moment
    let left: Promise<void> | null = null
    Object.defineProperty(answer.data, 'medications', {
      get() {
        left ??= initDb('farm-b')
        return [{ id: 'med-of-a', name: 'X' }]
      },
    })
    api.get.mockResolvedValueOnce(answer)
    await sync()
    await left

    expect(await db.medications.count()).toBe(0)
    expect(await lastPull()).toBeUndefined()
  })

  it('downloads the farm that is open now, without waiting for the old request', async () => {
    const held = heldRequest()
    api.get.mockImplementationOnce(held.call).mockResolvedValueOnce(pull(['cow-of-b']))
    const old = sync()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))

    await initDb('farm-b')
    await initialSync()
    await old

    expect(await tags()).toEqual(['cow-of-b'])
    expect(await lastPull()).toBe('2026-12-20T06:00:00.000Z')
    expect(connection.value).toBe('online')
    expect(isSyncing.value).toBe(false)
  })

  it('a second call for the same farm still leaves the running sync alone', async () => {
    const held = heldRequest()
    api.get.mockImplementationOnce(held.call)
    const first = sync()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    await initialSync()
    held.answer(pull(['cow-of-a']))
    await first
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(await tags()).toEqual(['cow-of-a'])
  })

  it('shows no last sync time of the farm before', async () => {
    lastSyncTime.value = '2026-12-20T05:00:00.000Z' as any
    await initDb('farm-b')
    api.get.mockRejectedValue(new Error('Network Error'))
    await initialSync()
    expect(lastSyncTime.value).toBeNull()
  })
})

it('another worker logging in on the same farm does not get the answer meant for the first', async () => {
  const held = heldRequest()
  api.get.mockImplementationOnce(held.call)
  const syncing = sync()
  await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
  destroyListeners() // what App.vue does at logout
  held.answer(pull(['cow-of-a']))
  await syncing
  expect(await tags()).toEqual([])
  expect(await lastPull()).toBeUndefined()
})

it('a push answered after the switch touches no entry of the other farm', async () => {
  const entry = (id: string) => ({
    id,
    entityType: 'animals',
    action: 'create',
    data: { id },
    createdAt: '2026-12-20T05:00:00.000Z',
    attempts: 0,
  })
  // The same queue number in both farms
  await db.syncQueue.put({ ...entry('a-1'), autoId: 1 })
  await initDb('farm-b')
  await db.syncQueue.put({ ...entry('b-1'), autoId: 1 })
  await initDb('farm-a')

  const held = heldRequest()
  api.post.mockImplementationOnce(held.call)
  api.get.mockResolvedValue(pull([]))
  const syncing = sync()
  await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
  await initDb('farm-b')
  held.answer({ data: { results: [{ id: 'a-1', entityType: 'animals', status: 'applied' }] } })
  await syncing

  expect((await db.syncQueue.toArray()).map((e: any) => e.id)).toEqual(['b-1'])
  await initDb('farm-a')
  expect((await db.syncQueue.toArray()).map((e: any) => e.id)).toEqual(['a-1'])
})

describe('a first download that never finished', () => {
  const open = async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    await init()
    await vi.advanceTimersByTimeAsync(2100)
    vi.useRealTimers()
  }

  it('starts again soon after opening', async () => {
    api.get.mockResolvedValue(pull(['cow-of-a']))
    await open()
    await vi.waitFor(async () => expect(await lastPull()).toBeTruthy())
    expect(await tags()).toEqual(['cow-of-a'])
  })

  it('not on a weak signal', async () => {
    connection.value = 'weak'
    await open()
    expect(api.get).not.toHaveBeenCalledWith('/sync/pull', expect.anything())
  })

  it('not for a super admin without a farm', async () => {
    await initDb(null)
    for (const t of db.tables) await t.clear()
    await open()
    expect(api.get).not.toHaveBeenCalled()
  })
})

describe('a push of a farm that was left (review 26.4)', () => {
  const entry = (id: string) => ({
    id,
    entityType: 'animals',
    action: 'create',
    data: { id },
    createdAt: '2026-12-20T05:00:00.000Z',
    attempts: 0,
  })

  it('is not sent when the farm is switched after its changes were picked', async () => {
    await db.syncQueue.add(entry('a-1'))
    // The switch happens while the push looks up the device id (the token is already B's)
    const meta = db.syncMeta
    const original = meta.get.bind(meta)
    vi.spyOn(meta, 'get').mockImplementation((async (key: any) => {
      const value = await original(key)
      if (key === 'deviceId') await initDb('farm-b')
      return value
    }) as any)
    api.get.mockResolvedValue(pull([]))
    await sync()
    expect(api.post).not.toHaveBeenCalled()
    await initDb('farm-a')
    expect((await db.syncQueue.toArray()).map((e: any) => e.id)).toEqual(['a-1'])
  })

  it('stopped for the next farm: the connection stays online, the next farm is downloaded', async () => {
    await db.syncQueue.add(entry('a-1'))
    const held = heldRequest()
    api.post.mockImplementationOnce(held.call)
    api.get.mockResolvedValue(pull(['cow-of-b']))
    const old = sync()
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    await initDb('farm-b')
    await initialSync()
    await old
    expect(connection.value).toBe('online')
    expect(await tags()).toEqual(['cow-of-b'])
    expect(api.post).toHaveBeenCalledTimes(1)
    await initDb('farm-a')
    // Still waiting in its own farm (in flight, so it is never folded into)
    expect((await db.syncQueue.toArray()).map((e: any) => e.id)).toEqual(['a-1'])
  })
})
