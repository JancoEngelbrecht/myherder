// Phase 29 part B: milk taken out of a session's usable milk, in the store.
// Real IndexedDB, real sync queue; only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'
import { useMilkTakenOutStore } from '../stores/milkTakenOut'
import { useAuthStore } from '../stores/auth'

const api = _api as unknown as MockedApi
const DATE = '2026-12-23'

const serverRow = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  recording_date: DATE,
  session: 'morning',
  litres: '5.00',
  reason: 'household',
  note: null,
  recorded_by: 'u2',
  recorded_by_name: 'Milla',
  created_at: '2026-12-23T05:00:00.000Z',
  updated_at: '2026-12-23T05:00:00.000Z',
  ...over,
})

let store: ReturnType<typeof useMilkTakenOutStore>

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  api.get.mockResolvedValue({ data: [] })
  setActivePinia(createPinia())
  useAuthStore().user = { id: 'u1', full_name: 'Sipho', role: 'worker' } as any
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-23T04:00:00Z' })
  store = useMilkTakenOutStore()
})

afterEach(() => destroyListeners())

const queue = () => db.syncQueue.toArray()

describe('milk taken out store', () => {
  it('online add: sent with the session it was typed for, kept on the device, shown', async () => {
    api.post.mockImplementation(async (_url, body) => ({
      data: serverRow({ ...body, recorded_by: 'u1', recorded_by_name: 'Sipho', litres: '7.50' }),
    }))
    await store.load(DATE, 'morning')
    await store.add(DATE, 'morning', { litres: 7.5, reason: 'calves', note: '  ' })

    expect(api.post).toHaveBeenCalledWith(
      '/milk-taken-out',
      expect.objectContaining({
        recording_date: DATE,
        session: 'morning',
        litres: 7.5,
        reason: 'calves',
        note: null,
      }),
      expect.objectContaining({ timeout: 8000 })
    )
    expect(store.rows).toHaveLength(1)
    expect(store.rows[0]).toMatchObject({ reason: 'calves', recorded_by_name: 'Sipho' })
    expect(await queue()).toHaveLength(0)
  })

  it('offline add, edit and delete: nothing is sent and nothing is left in the queue', async () => {
    connection.value = 'offline'
    await store.load(DATE, 'morning')
    await store.add(DATE, 'morning', { litres: 4, reason: 'household' })
    const id = store.rows[0].id
    let q = await queue()
    expect(q).toHaveLength(1)
    expect(q[0]).toMatchObject({ entityType: 'milkTakenOut', action: 'create', id })

    await store.update(id, { litres: 6 })
    q = await queue()
    expect(q).toHaveLength(1)
    expect(q[0].data).toMatchObject({ litres: 6, reason: 'household', session: 'morning' })
    expect(Number(store.rows[0].litres)).toBe(6)

    await store.remove(id)
    expect(await queue()).toHaveLength(0)
    expect(store.rows).toHaveLength(0)
    expect(await db.milkTakenOut.get(id)).toBeUndefined()
    expect(api.post).not.toHaveBeenCalled()
    expect(api.delete).not.toHaveBeenCalled()
  })

  it('offline add of a saved entry, then edit: only the changed field is queued', async () => {
    await db.milkTakenOut.put(serverRow({ recorded_by: 'u1' }))
    connection.value = 'offline'
    await store.load(DATE, 'morning')
    await store.update('s1', { litres: 5, reason: 'spoiled' })
    const [entry] = await queue()
    expect(entry).toMatchObject({ action: 'update', id: 's1' })
    expect(entry.data).toEqual({ reason: 'spoiled' })
    expect(entry.baseUpdatedAt).toBe('2026-12-23T05:00:00.000Z')
  })

  it('an edit of an entry only this device has seen sends no base version (no false clash)', async () => {
    let answer!: (v: any) => void
    api.post.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await store.load(DATE, 'morning')
    const adding = store.add(DATE, 'morning', { litres: 2, reason: 'household' })
    await vi.waitFor(() => expect(store.rows).toHaveLength(1))
    const id = store.rows[0].id
    connection.value = 'offline'
    await store.update(id, { litres: 3 })
    const [entry] = await queue()
    expect(entry).toMatchObject({ action: 'update', id })
    expect(entry.baseUpdatedAt ?? null).toBeNull()
    answer({ data: serverRow({ id, litres: '2.00' }) })
    await adding
  })

  it('switching session shows only that session', async () => {
    await db.milkTakenOut.bulkPut([
      serverRow({ id: 'a', session: 'morning' }),
      serverRow({ id: 'b', session: 'afternoon' }),
      serverRow({ id: 'c', recording_date: '2026-12-22', session: 'morning' }),
    ])
    connection.value = 'offline'
    await store.load(DATE, 'morning')
    expect(store.rows.map((r) => r.id)).toEqual(['a'])
    await store.load(DATE, 'afternoon')
    expect(store.rows.map((r) => r.id)).toEqual(['b'])
  })

  it("the server's answer: removes an entry deleted elsewhere, keeps an unsent one", async () => {
    await db.milkTakenOut.put(serverRow({ id: 'gone', updated_at: '2026-12-20T05:00:00.000Z' }))
    connection.value = 'offline'
    await store.add(DATE, 'morning', { litres: 2, reason: 'household' })
    const unsent = (await queue())[0].id
    connection.value = 'online'
    api.get.mockResolvedValue({
      data: [serverRow({ id: 'new', recording_date: `${DATE}T00:00:00Z` })],
    })

    await store.load(DATE, 'morning')

    const ids = store.rows.map((r) => r.id).sort()
    expect(ids).toEqual(['new', unsent].sort())
    expect((await db.milkTakenOut.get('new'))?.recording_date).toBe(DATE)
    expect(await db.milkTakenOut.get('gone')).toBeUndefined()
  })

  it('a refused add (validation) leaves nothing behind and says why', async () => {
    api.post.mockRejectedValue({ response: { status: 400, data: { error: 'bad' } } })
    await store.load(DATE, 'morning')
    await expect(store.add(DATE, 'morning', { litres: 3, reason: 'other' })).rejects.toBeTruthy()
    expect(store.rows).toHaveLength(0)
    expect(await db.milkTakenOut.count()).toBe(0)
    expect(await queue()).toHaveLength(0)
  })

  it('a sync refresh shows what the device holds now', async () => {
    connection.value = 'offline'
    await store.load(DATE, 'morning')
    await db.milkTakenOut.put(serverRow({ id: 'pulled' }))
    await store.refreshFromPhone()
    expect(store.rows.map((r) => r.id)).toEqual(['pulled'])
  })
})
