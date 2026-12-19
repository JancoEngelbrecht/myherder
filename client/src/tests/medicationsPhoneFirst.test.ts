// The medicines list shows the phone's copy first; a paged admin load stays server first.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useMedicationsStore } from '../stores/medications'
import { useAuthStore } from '../stores/auth'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))
const api = _api as unknown as MockedApi

const noAnswer = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })
const med = (id: string, name: string, extra: Record<string, any> = {}) => ({
  id,
  name,
  is_active: true,
  updated_at: '2026-01-01T00:00:00.000Z',
  ...extra,
})
const answer = (rows: any[]) => ({ data: rows, headers: { 'x-total-count': String(rows.length) } })

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00.000Z' })
})

afterEach(() => destroyListeners())

describe('medicines list (fetchAll)', () => {
  it('shows active medicines from the phone in the server order, then the server list', async () => {
    await db.medications.bulkPut([
      med('m2', 'penicillin'),
      med('m1', 'Amoxil'),
      med('m3', 'Old', { is_active: false }),
    ])
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)

    const store = useMedicationsStore()
    await store.fetchAll()
    expect(store.medications.map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(store.loading).toBe(false)

    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(
        '/medications',
        expect.objectContaining({ params: {}, timeout: 8000 })
      )
    )
    request.resolve(answer([med('m1', 'Amoxil'), med('m4', 'Zinc')]))
    await vi.waitFor(() => expect(store.medications.map((m) => m.id)).toEqual(['m1', 'm4']))
    expect(await db.medications.get('m4')).toBeTruthy()
  })

  it('inactive ones come too when asked for, with ?all=1', async () => {
    api.get.mockResolvedValue(answer([]))
    const store = useMedicationsStore()
    await store.fetchAll(true)
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(
        '/medications',
        expect.objectContaining({ params: { all: 1 } })
      )
    )
  })

  it('not online: no request, the phone answers, no error', async () => {
    connection.value = 'weak'
    await db.medications.put(med('m1', 'Amoxil'))
    const store = useMedicationsStore()
    await store.fetchAll()
    expect(api.get).not.toHaveBeenCalled()
    expect(store.medications).toHaveLength(1)
    expect(store.error).toBeNull()
  })

  it('a download that never finished waits for the server', async () => {
    await db.syncMeta.clear()
    api.get.mockResolvedValue(answer([med('m1', 'Amoxil')]))
    const store = useMedicationsStore()
    await store.fetchAll()
    expect(api.get).toHaveBeenCalled()
    expect(store.medications.map((m) => m.id)).toEqual(['m1'])
  })

  it('a request with no answer keeps the phone list and is no error; a refusal is one', async () => {
    await db.medications.put(med('m1', 'Amoxil'))
    api.get.mockRejectedValue(noAnswer())
    const store = useMedicationsStore()
    await store.fetchAll()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 20))
    expect(store.medications).toHaveLength(1)
    expect(store.error).toBeNull()

    connection.value = 'online' // the first failure made the connection weak
    api.get.mockRejectedValue(
      Object.assign(new Error('x'), { response: { status: 400, data: { error: 'Bad request' } } })
    )
    await store.fetchAll()
    await vi.waitFor(() => expect(store.error).toBe('Bad request'))
  })

  it('without the permission: no request, no rows, no error', async () => {
    useAuthStore().user = { id: 'u', role: 'worker', permissions: ['can_record_milk'] } as any
    await db.medications.put(med('m1', 'Amoxil'))
    const store = useMedicationsStore()
    await store.fetchAll()
    expect(api.get).not.toHaveBeenCalled()
    expect(store.medications).toEqual([])
    expect(store.error).toBeNull()
  })

  it('a medicine deactivated here while the request was out is not put back', async () => {
    await db.medications.bulkPut([med('m1', 'Amoxil'), med('m2', 'Zinc')])
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.patch.mockRejectedValue(noAnswer())
    api.put.mockRejectedValue(noAnswer())
    api.delete.mockRejectedValue(noAnswer())

    const store = useMedicationsStore()
    await store.fetchAll()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await store.deactivate('m1')

    request.resolve(answer([med('m1', 'Amoxil'), med('m2', 'Zinc')]))
    await new Promise((r) => setTimeout(r, 40))
    expect(store.medications.map((m) => m.id)).toEqual(['m2'])
  })

  it('a medicine added here while the request was out stays listed', async () => {
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.post.mockImplementation(async (_u: string, body: any) => ({
      data: { ...body, is_active: true, updated_at: new Date().toISOString() },
    }))

    const store = useMedicationsStore()
    await store.fetchAll()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    const made = await store.create({ name: 'New medicine' })

    request.resolve(answer([med('m1', 'Amoxil')]))
    await vi.waitFor(() =>
      expect(store.medications.map((m) => m.id).sort()).toEqual([made.id, 'm1'].sort())
    )
  })

  it('an older answer never replaces a newer one', async () => {
    const first = deferred<any>()
    const second = deferred<any>()
    api.get.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const store = useMedicationsStore()
    await store.fetchAll()
    await store.fetchAll()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    second.resolve(answer([med('new', 'New')]))
    await vi.waitFor(() => expect(store.medications.map((m) => m.id)).toEqual(['new']))
    first.resolve(answer([med('old', 'Old')]))
    await new Promise((r) => setTimeout(r, 30))
    expect(store.medications.map((m) => m.id)).toEqual(['new'])
  })

  it('a paged admin load asks the server first and keeps its total', async () => {
    await db.medications.put(med('local', 'Local'))
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    const store = useMedicationsStore()
    const loaded = store.fetchAll(true, { page: 1, limit: 10 })
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    // nothing from the phone first: the page needs the server's total
    expect(store.medications).toEqual([])
    request.resolve({ data: [med('m1', 'Amoxil')], headers: { 'x-total-count': '41' } })
    await loaded
    expect(store.medications.map((m) => m.id)).toEqual(['m1'])
    expect(store.total).toBe(41)
  })

  it('a paged load with no answer falls back to the phone list', async () => {
    await db.medications.put(med('local', 'Local'))
    api.get.mockRejectedValue(noAnswer())
    const store = useMedicationsStore()
    await store.fetchAll(true, { page: 1, limit: 10 })
    expect(store.medications.map((m) => m.id)).toEqual(['local'])
  })
})
