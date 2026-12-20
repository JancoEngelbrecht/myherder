// Health issues are read phone-first: the phone's rows show at once, the server's answer
// follows quietly and never undoes what this phone did meanwhile.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useHealthIssuesStore } from '../stores/healthIssues'
import { useAuthStore } from '../stores/auth'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
const api = _api as unknown as MockedApi

const noAnswer = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })

/** An unsent change, put in the queue directly (enqueue would also start a background sync). */
const queueUnsent = (entityType: string, action: string, id: string, data: Record<string, any>) =>
  db.syncQueue.add({
    id,
    entityType,
    action,
    data,
    createdAt: new Date().toISOString(),
    attempts: 0,
  })

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const issue = (id: string, extra: Record<string, any> = {}) => ({
  id,
  animal_id: 'cow-1',
  issue_types: ['mastitis'],
  severity: 'low',
  status: 'open',
  observed_at: '2026-03-01T08:00:00.000Z',
  updated_at: '2026-03-01T08:00:00.000Z',
  reported_by: 'u1',
  ...extra,
})
const page = (rows: any[]) => ({ data: rows, headers: { 'x-total-count': String(rows.length) } })
const login = (role: string, permissions: string[] = []) => {
  useAuthStore().user = { id: 'u1', username: 'w', full_name: 'Sipho', role, permissions } as any
}

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-03-01T00:00:00.000Z' })
  await db.animals.bulkPut([
    { id: 'cow-1', tag_number: 'T-001', name: 'Bessie', updated_at: 'x' },
    { id: 'cow-2', tag_number: 'T-002', name: 'Daisy', updated_at: 'x' },
  ])
})

afterEach(() => destroyListeners())

describe('open issues list (fetchAll)', () => {
  it('shows the phone filtered the same way before the server answers, then the server page', async () => {
    await db.healthIssues.bulkPut([
      issue('i1'),
      issue('i2', { status: 'resolved' }),
      issue('i3', { animal_id: 'cow-2', observed_at: '2026-03-02T08:00:00.000Z' }),
    ])
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)

    const store = useHealthIssuesStore()
    await store.fetchAll({ status: 'open', page: 1, limit: 20 })

    // On screen with the request still out: newest first, names filled in, real total
    expect(store.allIssues.map((i) => i.id)).toEqual(['i3', 'i1'])
    expect(store.allIssues[0]).toMatchObject({ tag_number: 'T-002', animal_name: 'Daisy' })
    expect(store.allIssuesTotal).toBe(2)
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(
        '/health-issues',
        expect.objectContaining({ timeout: 8000, params: { status: 'open', page: 1, limit: 20 } })
      )
    )

    request.resolve(page([issue('i1'), issue('i4', { tag_number: 'T-001' })]))
    await vi.waitFor(() => expect(store.allIssues.map((i) => i.id)).toContain('i4'))
    expect(store.allIssues.map((i) => i.id).sort()).toEqual(['i1', 'i4'])
    expect(store.allIssuesTotal).toBe(2)
    // what the server sent is kept for the next time without signal
    expect(await db.healthIssues.get('i4')).toBeTruthy()
  })

  it('not online: no request, the phone answers, no error', async () => {
    connection.value = 'weak'
    await db.healthIssues.put(issue('i1'))
    api.get.mockRejectedValue(noAnswer())

    const store = useHealthIssuesStore()
    await store.fetchAll({ page: 1, limit: 20 })

    expect(api.get).not.toHaveBeenCalled()
    expect(store.allIssues).toHaveLength(1)
    expect(store.allIssuesError).toBeNull()
    expect(store.allNotOnPhone).toBe(false)
  })

  it('an unfinished download is not "no issues": waits for the server, then says not on phone', async () => {
    await db.syncMeta.clear()
    connection.value = 'offline'
    api.get.mockRejectedValue(noAnswer())

    const store = useHealthIssuesStore()
    await store.fetchAll({ page: 1, limit: 20 })

    expect(api.get).toHaveBeenCalled()
    expect(store.allIssues).toEqual([])
    expect(store.allNotOnPhone).toBe(true)
    expect(store.allIssuesError).toBeNull()
  })

  it('a finished download with nothing in it is a plain empty list', async () => {
    connection.value = 'offline'
    const store = useHealthIssuesStore()
    await store.fetchAll({ page: 1, limit: 20 })
    expect(store.allIssues).toEqual([])
    expect(store.allNotOnPhone).toBe(false)
    expect(api.get).not.toHaveBeenCalled()
  })

  it('a refusal still shows, also after the phone rows were on screen', async () => {
    await db.healthIssues.put(issue('i1'))
    api.get.mockRejectedValue(
      Object.assign(new Error('no'), { response: { status: 400, data: { error: 'Bad filter' } } })
    )
    const store = useHealthIssuesStore()
    await store.fetchAll({ page: 1 })
    await vi.waitFor(() => expect(store.allIssuesError).toBe('Bad filter'))
  })

  it('without the permission: no request, no rows of the phone, no error', async () => {
    login('worker', ['can_record_milk'])
    await db.healthIssues.put(issue('i1'))

    const store = useHealthIssuesStore()
    await store.fetchAll({ page: 1 })
    await store.fetchByAnimal('cow-1')
    await expect(store.fetchOne('i1')).rejects.toBeTruthy()

    expect(api.get).not.toHaveBeenCalled()
    expect(store.allIssues).toEqual([])
    expect(store.issues).toEqual([])
    expect(store.error).toBeNull()
    expect(store.allIssuesError).toBeNull()
  })

  it('an older answer never replaces a newer one', async () => {
    const first = deferred<any>()
    const second = deferred<any>()
    api.get.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const store = useHealthIssuesStore()
    await store.fetchAll({ status: 'open', page: 1 })
    await store.fetchAll({ status: 'treating', page: 1 })
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))

    second.resolve(page([issue('new', { status: 'treating' })]))
    await vi.waitFor(() => expect(store.allIssues.map((i) => i.id)).toEqual(['new']))
    first.resolve(page([issue('old')]))
    await new Promise((r) => setTimeout(r, 20))
    expect(store.allIssues.map((i) => i.id)).toEqual(['new'])
  })

  it('a status changed while the request was out is not undone by the answer', async () => {
    await db.healthIssues.bulkPut([issue('i1'), issue('i2')])
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.patch.mockRejectedValue(noAnswer())

    const store = useHealthIssuesStore()
    await store.fetchAll({ status: 'open', page: 1, limit: 20 })
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    // saved on the phone (the request to the server gets no answer: queued)
    await store.updateStatus('i1', 'resolved')

    // the answer was made before and still says open
    request.resolve(page([issue('i1'), issue('i2')]))
    await vi.waitFor(() => expect(store.allIssues.map((i) => i.id)).toEqual(['i2']))
    // the screen equals the server's answer plus this phone's change: the resolved one left "open"
    expect(store.allIssuesTotal).toBe(1)
    // and the phone's row was not overwritten with the old status
    expect((await db.healthIssues.get('i1')).status).toBe('resolved')
  })

  it('an issue deleted here meanwhile stays gone, also on the phone', async () => {
    await db.healthIssues.bulkPut([issue('i1'), issue('i2')])
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.delete.mockResolvedValue({})
    login('admin')

    const store = useHealthIssuesStore()
    await store.fetchAll({ page: 1, limit: 20 })
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await store.remove('i1')

    request.resolve(page([issue('i1'), issue('i2')]))
    await vi.waitFor(() => expect(api.get.mock.results.length).toBeGreaterThan(0))
    await new Promise((r) => setTimeout(r, 30))
    expect(store.allIssues.map((i) => i.id)).toEqual(['i2'])
    expect(await db.healthIssues.get('i1')).toBeUndefined()
  })

  it('an issue created here meanwhile stays listed', async () => {
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.post.mockRejectedValue(noAnswer())
    await db.healthIssues.put(issue('i2'))

    const store = useHealthIssuesStore()
    await store.fetchAll({ status: 'open', page: 1, limit: 20 })
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    const made = await store.create({
      animal_id: 'cow-2',
      issue_types: ['lameness'],
      severity: 'low',
      observed_at: '2026-03-05T08:00:00.000Z',
    })
    // the new issue is on the screen list through the answer merge, not only in memory
    request.resolve(page([issue('i2')]))
    await vi.waitFor(() => expect(store.allIssues.map((i) => i.id)).toContain(made.id))
    expect(store.allIssues.map((i) => i.id).sort()).toEqual([made.id, 'i2'].sort())
    expect(store.allIssuesTotal).toBe(2)
  })

  it('the database closing (farm switch) while the request is out: nothing is applied', async () => {
    await db.healthIssues.put(issue('i1'))
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)

    const store = useHealthIssuesStore()
    await store.fetchAll({ page: 1 })
    db.close()
    request.resolve(page([issue('other-farm')]))
    await new Promise((r) => setTimeout(r, 30))
    expect(store.allIssues.map((i) => i.id)).toEqual(['i1'])
    await db.open()
  })
})

describe('one animal (fetchByAnimal)', () => {
  it('removes rows deleted elsewhere after a complete answer, except unsent ones', async () => {
    await db.healthIssues.bulkPut([issue('keep'), issue('gone'), issue('unsent')])
    await queueUnsent('healthIssues', 'update', 'unsent', { status: 'resolved' })
    api.get.mockResolvedValue({ data: [issue('keep')] })

    const store = useHealthIssuesStore()
    await store.fetchByAnimal('cow-1')
    await vi.waitFor(() =>
      expect(
        store
          .getAnimalIssues('cow-1')
          .map((i) => i.id)
          .sort()
      ).toEqual(['keep', 'unsent'])
    )
    expect(await db.healthIssues.get('gone')).toBeUndefined()
    expect(await db.healthIssues.get('unsent')).toBeTruthy()
  })

  it('does not remove an issue made after the request started', async () => {
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.post.mockImplementation(async (_url: string, body: any) => ({
      data: issue(body.id, { updated_at: new Date().toISOString() }),
    }))

    const store = useHealthIssuesStore()
    await store.fetchByAnimal('cow-1')
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    const made = await store.create({ animal_id: 'cow-1', issue_types: ['x'], severity: 'low' })

    request.resolve({ data: [] })
    await new Promise((r) => setTimeout(r, 30))
    expect(store.getAnimalIssues('cow-1').map((i) => i.id)).toEqual([made.id])
    expect(await db.healthIssues.get(made.id)).toBeTruthy()
  })

  it('a row with unsent changes is not overwritten by the answer in the database', async () => {
    await db.healthIssues.put(issue('i1', { status: 'resolved' }))
    await queueUnsent('healthIssues', 'update', 'i1', { status: 'resolved' })
    api.get.mockResolvedValue({ data: [issue('i1', { status: 'open' })] })

    const store = useHealthIssuesStore()
    await store.fetchByAnimal('cow-1')
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 30))
    expect((await db.healthIssues.get('i1')).status).toBe('resolved')
    expect(store.getAnimalIssues('cow-1')[0].status).toBe('resolved')
  })

  it('overlapping reads of two animals end with the spinner off', async () => {
    const a = deferred<any>()
    const b = deferred<any>()
    api.get.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    await db.syncMeta.clear() // nothing on the phone: wait for the server

    const store = useHealthIssuesStore()
    const p1 = store.fetchByAnimal('cow-1')
    const p2 = store.fetchByAnimal('cow-2')
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    expect(store.loadingByCow).toBe(true)
    b.resolve({ data: [] })
    await p2
    expect(store.loadingByCow).toBe(true) // one still out
    a.resolve({ data: [] })
    await p1
    expect(store.loadingByCow).toBe(false)
  })

  it('says "not on this phone yet" for an unfinished download with no answer', async () => {
    await db.syncMeta.clear()
    api.get.mockRejectedValue(noAnswer())
    const store = useHealthIssuesStore()
    await store.fetchByAnimal('cow-1')
    expect(store.animalNotOnPhone).toBe(true)
    expect(store.error).toBeNull()
  })
})

describe('one issue (fetchOne)', () => {
  it('after the server says it is gone, the phone drops it (unless unsent)', async () => {
    await db.healthIssues.put(issue('i1'))
    api.get.mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404 } }))

    const store = useHealthIssuesStore()
    const shown = await store.fetchOne('i1')
    expect(shown.id).toBe('i1')
    await vi.waitFor(() => expect(store.getById('i1')).toBeNull())
    expect(await db.healthIssues.get('i1')).toBeUndefined()
  })

  it('a change made here while the request was out wins over the server copy', async () => {
    await db.healthIssues.put(issue('i1'))
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.patch.mockRejectedValue(noAnswer())

    const store = useHealthIssuesStore()
    await store.fetchOne('i1')
    await store.updateStatus('i1', 'resolved')
    request.resolve({ data: issue('i1', { status: 'open' }) })
    await new Promise((r) => setTimeout(r, 30))
    expect(store.getById('i1').status).toBe('resolved')
  })
})

describe('comments', () => {
  it('are read only online, with the short limit', async () => {
    api.get.mockResolvedValue({ data: [] })
    const store = useHealthIssuesStore()
    await store.fetchComments('i1')
    expect(api.get).toHaveBeenCalledWith(
      '/health-issues/i1/comments',
      expect.objectContaining({ timeout: 8000 })
    )
  })
})

describe('names on screen', () => {
  it('a status changed without signal keeps the tag and name on screen, stored without them', async () => {
    await db.healthIssues.put(issue('i1'))
    connection.value = 'weak'
    const store = useHealthIssuesStore()
    await store.fetchOne('i1')

    const updated = await store.updateStatus('i1', 'treating')

    const onScreen = { status: 'treating', tag_number: 'T-001', animal_name: 'Bessie' }
    expect(updated).toMatchObject(onScreen)
    expect(store.getById('i1')).toMatchObject(onScreen)
    expect(await db.healthIssues.get('i1')).toEqual(issue('i1', { status: 'treating' }))
  })

  it('a renamed tag shows the new one, also on a row stored with the old', async () => {
    await db.healthIssues.put(issue('i1', { tag_number: 'OLD-9', animal_name: 'Old' }))
    connection.value = 'weak'
    const store = useHealthIssuesStore()
    expect(await store.fetchOne('i1')).toMatchObject({ tag_number: 'T-001' })
    await store.fetchAll({ search: 't-001', page: 1, limit: 20 })
    expect(store.allIssues.map((i) => i.id)).toEqual(['i1'])
  })

  it('a list asked for while a status save is out does not undo it', async () => {
    await db.healthIssues.put(issue('i1'))
    const save = deferred<any>()
    const list = deferred<any>()
    api.patch.mockReturnValue(save.promise)
    api.get.mockReturnValue(list.promise)
    const store = useHealthIssuesStore()
    const saving = store.updateStatus('i1', 'treating')
    await new Promise((r) => setTimeout(r, 20))
    await store.fetchByAnimal('cow-1') // asked before the save is done
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    save.resolve({ data: issue('i1', { status: 'treating' }) })
    await saving
    list.resolve(page([issue('i1')])) // read on the server before the save
    await new Promise((r) => setTimeout(r, 50))

    expect(store.getAnimalIssues('cow-1').map((i) => i.status)).toEqual(['treating'])
    expect((await db.healthIssues.get('i1')).status).toBe('treating')
  })
})
