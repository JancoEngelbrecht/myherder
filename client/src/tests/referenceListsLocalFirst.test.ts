// Phase 26.3: breed types, issue types and species show the phone's copy at once; the
// server's answer never undoes what this phone changed meanwhile. Real IndexedDB and sync
// queue, only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useBreedTypesStore } from '../stores/breedTypes'
import { useIssueTypesStore } from '../stores/issueTypes'
import { useMedicationsStore } from '../stores/medications'
import { useSpeciesStore } from '../stores/species'
import { mergeReferenceRows } from '../services/referenceRead'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, enqueue, destroyListeners } from '../services/syncManager'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const noAnswer = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })
const refused = (status: number) => Object.assign(new Error('refused'), { response: { status } })

function defer<T = any>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const OLD = '2026-03-01T05:00:00.000Z'
const NEWER = '2026-03-01T06:30:00.000Z'

const breed = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  code: id,
  name: id.toUpperCase(),
  is_active: true,
  sort_order: 0,
  updated_at: OLD,
  ...extra,
})

beforeEach(async () => {
  vi.clearAllMocks()
  for (const m of [api.get, api.post, api.put, api.patch, api.delete]) m.mockReset()
  api.get.mockImplementation(() => new Promise(() => {}))
  connection.value = 'online'
  setActivePinia(createPinia())
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

afterEach(async () => {
  await new Promise((r) => setTimeout(r, 20))
  destroyListeners()
})

describe('mergeReferenceRows', () => {
  const none = { ids: new Set<string>(), deleted: new Set<string>() }
  const base = { phone: new Map<string, any>(), queued: none }

  it('takes the server’s rows as they are when nothing happened here', () => {
    const rows = mergeReferenceRows({
      ...base,
      server: [breed('a'), breed('b')],
      current: [breed('a')],
      startIds: new Set(['a']),
    })
    expect(rows.map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('keeps the phone’s version of a row with an unsent change or a newer save', () => {
    const mine = breed('a', { name: 'Mine', updated_at: NEWER })
    const sent = breed('b', { name: 'Unsent' })
    const rows = mergeReferenceRows({
      server: [breed('a'), breed('b')],
      current: [mine, sent],
      startIds: new Set(['a', 'b']),
      phone: new Map([
        ['a', mine],
        ['b', sent],
      ]),
      queued: { ids: new Set(['b']), deleted: new Set() },
    })
    expect(rows.map((r) => r.name)).toEqual(['Mine', 'Unsent'])
  })

  it('a row removed here (on screen at the start, gone now, or queued delete) stays gone', () => {
    const rows = mergeReferenceRows({
      ...base,
      server: [breed('a'), breed('b'), breed('c')],
      current: [breed('c')],
      startIds: new Set(['a', 'c']),
      queued: { ids: new Set(['b']), deleted: new Set(['b']) },
    })
    expect(rows.map((r) => r.id)).toEqual(['c'])
  })

  it('a row added here stays listed, one the server dropped is dropped', () => {
    const rows = mergeReferenceRows({
      ...base,
      server: [breed('a')],
      current: [breed('a'), breed('new'), breed('stale')],
      startIds: new Set(['a', 'stale']),
    })
    expect(rows.map((r) => r.id)).toEqual(['a', 'new'])
  })

  it('an unsent create that was on screen at the start stays listed', () => {
    const rows = mergeReferenceRows({
      ...base,
      server: [breed('a')],
      current: [breed('a'), breed('queued')],
      startIds: new Set(['a', 'queued']),
      queued: { ids: new Set(['queued']), deleted: new Set() },
    })
    expect(rows.map((r) => r.id)).toEqual(['a', 'queued'])
  })
})

describe('breed types, phone first', () => {
  it('shows the stored list before the server answers, and resolves', async () => {
    await db.breedTypes.bulkPut([breed('jersey'), breed('old', { is_active: false })])
    const store = useBreedTypesStore()

    await store.fetchActive()

    expect(store.types.map((t) => t.id)).toEqual(['jersey'])
    expect(store.loading).toBe(false)
  })

  it('fetchAll shows inactive ones too', async () => {
    await db.breedTypes.bulkPut([breed('jersey'), breed('old', { is_active: false })])
    const store = useBreedTypesStore()
    await store.fetchAll()
    expect(store.types).toHaveLength(2)
  })

  it('weak signal: no request', async () => {
    connection.value = 'weak'
    await db.breedTypes.put(breed('jersey'))
    const store = useBreedTypesStore()
    await store.fetchActive()
    expect(api.get).not.toHaveBeenCalled()
    expect(store.hasData).toBe(true)
  })

  it('nothing stored: waits for the server; no answer gives the built-in breeds', async () => {
    api.get.mockRejectedValue(noAnswer())
    const store = useBreedTypesStore()
    await store.fetchActive()
    expect(store.types.length).toBeGreaterThan(0)
    expect(store.types[0].id).toMatch(/^_fb_/)
  })

  it('the server’s answer replaces the list and is stored', async () => {
    await db.breedTypes.put(breed('jersey'))
    api.get.mockResolvedValue({ data: [breed('jersey'), breed('nguni')] })
    const store = useBreedTypesStore()

    await store.fetchActive()
    await vi.waitFor(() => expect(store.types).toHaveLength(2))

    expect((await db.breedTypes.get('nguni')).name).toBe('NGUNI')
  })

  it('a breed edited here while the request was out is not undone by the answer', async () => {
    await db.breedTypes.bulkPut([breed('a'), breed('b')])
    const answer = defer()
    api.get.mockReturnValue(answer.promise)
    const store = useBreedTypesStore()
    await store.fetchActive()

    // Saved offline on the phone: the stored row and the queue both carry it
    await db.breedTypes.put(breed('a', { name: 'Edited', updated_at: NEWER }))
    await enqueue('breedTypes', 'update', 'a', { name: 'Edited' })
    store.types = store.types.map((t) => (t.id === 'a' ? { ...t, name: 'Edited' } : t))
    answer.resolve({ data: [breed('a'), breed('b')] })
    await vi.waitFor(() => expect(store.loading).toBe(false))
    await new Promise((r) => setTimeout(r, 20))

    expect(store.types.find((t) => t.id === 'a')?.name).toBe('Edited')
    expect((await db.breedTypes.get('a')).name).toBe('Edited')
  })

  it('a breed removed here while the request was out does not come back', async () => {
    await db.breedTypes.bulkPut([breed('a'), breed('b')])
    const answer = defer()
    api.get.mockReturnValue(answer.promise)
    const store = useBreedTypesStore()
    await store.fetchActive()

    store.types = store.types.filter((t) => t.id !== 'b')
    await db.breedTypes.delete('b')
    answer.resolve({ data: [breed('a'), breed('b')] })
    await new Promise((r) => setTimeout(r, 30))

    expect(store.types.map((t) => t.id)).toEqual(['a'])
    expect(await db.breedTypes.get('b')).toBeUndefined()
  })

  it('an older answer does not replace a newer read', async () => {
    await db.breedTypes.put(breed('a'))
    const slow = defer()
    const fast = defer()
    api.get.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise)
    const store = useBreedTypesStore()
    await store.fetchActive()
    await store.fetchActive()

    fast.resolve({ data: [breed('a'), breed('new')] })
    await vi.waitFor(() => expect(store.types).toHaveLength(2))
    slow.resolve({ data: [breed('a')] })
    await new Promise((r) => setTimeout(r, 30))

    expect(store.types).toHaveLength(2)
  })
})

describe('issue types, phone first', () => {
  const issue = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    code: id,
    name: id,
    is_active: 1,
    sort_order: 0,
    updated_at: OLD,
    ...extra,
  })

  it('shows the stored active types at once', async () => {
    await db.issueTypes.bulkPut([issue('mastitis'), issue('off', { is_active: 0 })])
    const store = useIssueTypesStore()

    await store.fetchAll()

    expect(store.issueTypes.map((t) => t.id)).toEqual(['mastitis'])
    expect(store.activeTypes).toHaveLength(1)
  })

  it('a paged admin load asks the server first and never shows the phone’s whole list as a page', async () => {
    await db.issueTypes.bulkPut([issue('a'), issue('b'), issue('c')])
    const answer = defer()
    api.get.mockReturnValue(answer.promise)
    const store = useIssueTypesStore()

    const done = store.fetchAll(true, { page: 1, limit: 2 })
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    expect(store.issueTypes).toEqual([])

    answer.resolve({ data: [issue('a'), issue('b')], headers: { 'x-total-count': '3' } })
    await done
    expect(store.issueTypes.map((t) => t.id)).toEqual(['a', 'b'])
    expect(store.total).toBe(3)
  })

  it('a paged load that gets no answer falls back to the phone’s list', async () => {
    await db.issueTypes.bulkPut([issue('a'), issue('b')])
    api.get.mockRejectedValue(noAnswer())
    const store = useIssueTypesStore()

    await store.fetchAll(true, { page: 1, limit: 2 })

    expect(store.issueTypes).toHaveLength(2)
  })
})

describe('species, phone first', () => {
  const sp = (id: string, code: string) => ({
    id,
    code,
    name: code,
    is_active: true,
    config: JSON.stringify({ terminology: { singular: code } }),
  })

  it('shows the stored species with the config decoded', async () => {
    await db.species.put(sp('s1', 'sheep'))
    const store = useSpeciesStore()

    await store.fetchAll()

    expect(store.all[0].config.terminology.singular).toBe('sheep')
    expect(store.hasData).toBe(true)
  })

  it('stores the server’s answer with the config as text', async () => {
    api.get.mockResolvedValue({ data: [{ ...sp('s1', 'cattle'), config: { a: 1 } }] })
    const store = useSpeciesStore()

    await store.fetchAll()

    expect(store.all[0].config).toEqual({ a: 1 })
    expect(typeof (await db.species.get('s1')).config).toBe('string')
  })

  it('a refusal rejects only when the phone had nothing to show', async () => {
    api.get.mockRejectedValue(refused(500))
    await expect(useSpeciesStore().fetchAll()).rejects.toMatchObject({
      response: { status: 500 },
    })

    await db.species.put(sp('s1', 'sheep'))
    await expect(useSpeciesStore().fetchAll()).resolves.toBeUndefined()
  })

  it('no answer with nothing stored resolves quietly', async () => {
    api.get.mockRejectedValue(noAnswer())
    await expect(useSpeciesStore().fetchAll()).resolves.toBeUndefined()
  })
})

describe('what does not belong on screen', () => {
  it('another farm’s list goes when this phone has none and nothing answers', async () => {
    api.get.mockRejectedValue(noAnswer())
    const breeds = useBreedTypesStore()
    breeds.types = [breed('other-farm')]
    const meds = useMedicationsStore()
    meds.medications = [{ id: 'other-farm', name: 'X', is_active: true }]

    await Promise.all([breeds.fetchAll(), meds.fetchAll()])

    await vi.waitFor(() => {
      expect(breeds.types.map((t) => t.id)).not.toContain('other-farm')
      expect(breeds.types.length).toBeGreaterThan(0) // the built-in breeds
      expect(meds.medications).toEqual([])
    })
  })

  it('an unsent row of page 1 is not added to page 2', () => {
    const rows = mergeReferenceRows({
      server: [breed('b')],
      current: [breed('a')],
      startIds: new Set(['a']),
      phone: new Map(),
      queued: { ids: new Set(['a']), deleted: new Set() },
      page: true,
    })
    expect(rows.map((r) => r.id)).toEqual(['b'])
  })
})
