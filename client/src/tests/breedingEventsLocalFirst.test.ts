// Phase 26.3: breeding events, the alerts list and the edit load show what the phone has
// at once; the server's answer follows without undoing what the phone did meanwhile.
// Real IndexedDB and sync queue, only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useBreedingEventsStore } from '../stores/breedingEvents'
import { useAuthStore } from '../stores/auth'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, enqueue, destroyListeners } from '../services/syncManager'
import { NotOnPhoneError } from '../utils/phoneRead'
import { farmDate, addDays } from '../utils/farmTime'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const noAnswer = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })
const refused = (status = 403) => Object.assign(new Error('refused'), { response: { status } })

function defer<T = any>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const OLD = '2026-03-01T05:00:00.000Z'
const NEWER = '2026-03-01T06:30:00.000Z'

const animal = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  tag_number: `T-${id}`,
  name: null,
  sex: 'female',
  status: 'active',
  updated_at: OLD,
  ...extra,
})

const event = (
  id: string,
  animal_id: string,
  day: number,
  extra: Record<string, unknown> = {}
) => ({
  id,
  animal_id,
  event_type: 'heat_observed',
  event_date: `2026-03-${String(day).padStart(2, '0')}T08:00:00.000Z`,
  notes: null,
  updated_at: OLD,
  ...extra,
})

/** Answers of the GET /breeding-events list shape. */
const page = (rows: any[], total = rows.length) => ({ data: { data: rows, total } })

async function markPulled() {
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-03-01T04:00:00Z' })
}

async function phoneHas(events: any[], animals = [animal('a1'), animal('a2')]) {
  await db.animals.bulkPut(animals)
  await db.breedingEvents.bulkPut(events)
}

let store: ReturnType<typeof useBreedingEventsStore>

beforeEach(async () => {
  vi.clearAllMocks()
  for (const m of [api.get, api.post, api.put, api.patch, api.delete]) m.mockReset()
  api.get.mockImplementation(() => new Promise(() => {}))
  connection.value = 'online'
  setActivePinia(createPinia())
  store = useBreedingEventsStore()
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

afterEach(async () => {
  // A read answered from the phone still sends its request a moment later: let it, here
  await new Promise((r) => setTimeout(r, 20))
  destroyListeners()
})

const listCalls = () => api.get.mock.calls.filter(([url]) => url === '/breeding-events')

describe('events list, phone first', () => {
  it('shows the phone’s events at once, filtered and paged as the server would', async () => {
    await markPulled()
    await phoneHas([
      event('e1', 'a1', 1),
      event('e2', 'a1', 2, { event_type: 'calving' }),
      event('e3', 'a2', 3, { event_type: 'calving' }),
    ])

    const rows = await store.fetchAll({ page: 1, limit: 20, event_type: 'calving' })

    expect(rows.map((e) => e.id)).toEqual(['e3', 'e2'])
    expect(store.events.map((e) => e.id)).toEqual(['e3', 'e2'])
    expect(store.total).toBe(2)
    expect(store.events[0].tag_number).toBe('T-a2')
    expect(store.loading).toBe(false)
  })

  it('weak signal: no request, the phone’s list is the answer', async () => {
    connection.value = 'weak'
    await markPulled()
    await phoneHas([event('e1', 'a1', 1)])

    await store.fetchAll({ page: 1, limit: 20 })

    expect(listCalls()).toHaveLength(0)
    expect(store.events).toHaveLength(1)
    expect(store.error).toBeNull()
  })

  it('the server’s answer replaces the list, with its total, and is stored', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1)])
    const answer = defer()
    api.get.mockReturnValue(answer.promise)

    await store.fetchAll({ page: 1, limit: 20 })
    expect(store.events.map((e) => e.id)).toEqual(['e1'])

    answer.resolve(page([event('e1', 'a1', 1), event('e9', 'a2', 9)], 41))
    await vi.waitFor(() => expect(store.total).toBe(41))
    expect(store.events.map((e) => e.id)).toEqual(['e9', 'e1'])
    expect(await db.breedingEvents.get('e9')).toBeTruthy()
    expect(listCalls()[0][1]).toMatchObject({ params: { page: 1, limit: 20 }, timeout: 8000 })
  })

  it('a worker without can_log_breeding: no request, no rows, no message', async () => {
    useAuthStore().user = { id: 'w', role: 'worker', permissions: ['can_record_milk'] } as any
    await markPulled()
    await phoneHas([event('e1', 'a1', 1)])

    const rows = await store.fetchAll({ page: 1, limit: 20 })

    expect(rows).toEqual([])
    expect(store.events).toEqual([])
    expect(store.total).toBe(0)
    expect(store.error).toBeNull()
    expect(store.notOnPhone).toBe(false)
    expect(api.get).not.toHaveBeenCalled()
  })

  it('an unfinished download is not "nothing here": the server is waited for', async () => {
    await phoneHas([event('e1', 'a1', 1)])
    const answer = defer()
    api.get.mockReturnValue(answer.promise)

    let settled = false
    const done = store.fetchAll({ page: 1, limit: 20 }).then(() => (settled = true))
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(store.events).toEqual([])

    answer.resolve(page([event('e5', 'a1', 5)]))
    await done
    expect(store.events.map((e) => e.id)).toEqual(['e5'])
    expect(store.notOnPhone).toBe(false)
  })

  it('unfinished download and no answer: says the data is not on the phone, no red error', async () => {
    api.get.mockRejectedValue(noAnswer())

    await store.fetchAll({ page: 1, limit: 20 })

    expect(store.events).toEqual([])
    expect(store.notOnPhone).toBe(true)
    expect(store.error).toBeNull()
    expect(store.loading).toBe(false)
  })

  it('a finished download with nothing in it is simply empty', async () => {
    connection.value = 'weak'
    await markPulled()

    await store.fetchAll({ page: 1, limit: 20 })

    expect(store.events).toEqual([])
    expect(store.notOnPhone).toBe(false)
  })

  it('no answer keeps the phone’s list without an error', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1)])
    api.get.mockRejectedValue(noAnswer())

    await store.fetchAll({ page: 1, limit: 20 })
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 10))

    expect(store.events).toHaveLength(1)
    expect(store.error).toBeNull()
  })

  it('a refusal still shows, beside the phone’s list', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1)])
    api.get.mockRejectedValue(refused(400))

    await store.fetchAll({ page: 1, limit: 20 })
    await vi.waitFor(() => expect(store.error).not.toBeNull())

    expect(store.events).toHaveLength(1)
  })

  it('an older answer never replaces a newer read', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1), event('e2', 'a1', 2, { event_type: 'calving' })])
    const slow = defer()
    const fast = defer()
    api.get.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise)

    await store.fetchAll({ page: 1, limit: 20 })
    await store.fetchAll({ page: 1, limit: 20, event_type: 'calving' })
    fast.resolve(page([event('e2', 'a1', 2, { event_type: 'calving' })]))
    await vi.waitFor(() => expect(store.total).toBe(1))
    slow.resolve(page([event('e1', 'a1', 1), event('e2', 'a1', 2)], 2))
    await new Promise((r) => setTimeout(r, 10))

    expect(store.events.map((e) => e.id)).toEqual(['e2'])
    expect(store.total).toBe(1)
  })
})

describe('events list, late answers', () => {
  it('an edit, a delete and a create made on the phone survive an older answer', async () => {
    await markPulled()
    // e1 edited here, e2 deleted here, e3 created here: all still unsent
    await phoneHas([event('e1', 'a1', 1, { notes: 'phone note' }), event('e3', 'a1', 3)])
    await enqueue('breedingEvents', 'update', 'e1', { notes: 'phone note' })
    await enqueue('breedingEvents', 'delete', 'e2', { id: 'e2' })
    await enqueue('breedingEvents', 'create', 'e3', { id: 'e3', animal_id: 'a1' })
    const answer = defer()
    api.get.mockReturnValue(answer.promise)

    await store.fetchAll({ page: 1, limit: 20 })
    answer.resolve(page([event('e1', 'a1', 1, { notes: 'old' }), event('e2', 'a1', 2)], 2))
    await vi.waitFor(() => expect(store.events.some((e) => e.id === 'e2')).toBe(false))

    expect(store.events.find((e) => e.id === 'e1')?.notes).toBe('phone note')
    expect(store.events.map((e) => e.id).sort()).toEqual(['e1', 'e3'])
    expect(store.total).toBe(2)
    // The stored rows are untouched too
    expect((await db.breedingEvents.get('e1'))?.notes).toBe('phone note')
  })

  it('an event saved online while the request was out stays listed', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1)])
    const answer = defer()
    api.get.mockReturnValue(answer.promise)
    await store.fetchAll({ page: 1, limit: 20 })

    api.post.mockResolvedValue({ data: event('e7', 'a1', 7, { updated_at: NEWER }) })
    await store.createEvent({ animal_id: 'a1', event_type: 'heat_observed', event_date: 'x' })
    answer.resolve(page([event('e1', 'a1', 1)]))
    await vi.waitFor(() => expect(store.total).toBe(2))

    expect(store.events.map((e) => e.id)).toContain('e7')
  })

  it('an event deleted online while the request was out does not come back', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1), event('e2', 'a1', 2)])
    const answer = defer()
    api.get.mockReturnValue(answer.promise)
    await store.fetchAll({ page: 1, limit: 20 })

    api.delete.mockResolvedValue({ data: {} })
    await store.deleteEvent('e2')
    answer.resolve(page([event('e1', 'a1', 1), event('e2', 'a1', 2)], 2))
    await vi.waitFor(() => expect(store.total).toBe(1))

    expect(store.events.map((e) => e.id)).toEqual(['e1'])
    expect(await db.breedingEvents.get('e2')).toBeUndefined()
  })

  it('a row with unsent changes is not overwritten in the stored copy by the answer', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1, { notes: 'mine' })])
    await enqueue('breedingEvents', 'update', 'e1', { notes: 'mine' })
    api.get.mockResolvedValue(page([event('e1', 'a1', 1, { notes: 'server', updated_at: NEWER })]))

    await store.fetchAll({ page: 1, limit: 20 })
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 20))

    expect((await db.breedingEvents.get('e1'))?.notes).toBe('mine')
  })
})

describe('events of one animal', () => {
  it('returns a plain array and leaves the list state alone', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1), event('e2', 'a2', 2), event('e3', 'a1', 3)])
    store.events = [{ id: 'keep' }] as any

    const rows = await store.fetchForCow('a1')

    expect(rows.map((e) => e.id)).toEqual(['e3', 'e1'])
    expect(store.events).toEqual([{ id: 'keep' }])
    expect(store.loading).toBe(false)
  })

  it('a complete answer removes cached events deleted elsewhere, not unsent or newer ones', async () => {
    await markPulled()
    await phoneHas([
      event('e1', 'a1', 1),
      event('gone', 'a1', 2),
      event('unsent', 'a1', 3),
      event('fresh', 'a1', 4, { updated_at: new Date(Date.now() + 1000).toISOString() }),
    ])
    await enqueue('breedingEvents', 'create', 'unsent', { id: 'unsent', animal_id: 'a1' })
    const later = vi.fn()
    api.get.mockResolvedValue({ data: [event('e1', 'a1', 1)] })

    await store.fetchForCow('a1', later)
    await vi.waitFor(() => expect(later).toHaveBeenCalled())

    const left = (await db.breedingEvents.toArray()).map((e) => e.id).sort()
    expect(left).toEqual(['e1', 'fresh', 'unsent'])
    expect(later.mock.calls[0][0].map((e: any) => e.id)).toEqual(['unsent', 'e1'])
  })

  it('a filtered answer is not complete: nothing is removed', async () => {
    await markPulled()
    await phoneHas([event('e1', 'a1', 1), event('e2', 'a1', 2, { event_type: 'calving' })])
    api.get.mockResolvedValue({ data: [event('e2', 'a1', 2, { event_type: 'calving' })] })

    await store.fetchAll({ animal_id: 'a1', event_type: 'calving' })
    await new Promise((r) => setTimeout(r, 20))

    expect(await db.breedingEvents.get('e1')).toBeTruthy()
  })

  it('not allowed: no request and an empty array', async () => {
    useAuthStore().user = { id: 'w', role: 'worker', permissions: [] } as any
    await markPulled()
    await phoneHas([event('e1', 'a1', 1)])

    expect(await store.fetchForCow('a1')).toEqual([])
    expect(api.get).not.toHaveBeenCalled()
  })
})

describe('alerts, phone first', () => {
  const today = () => farmDate(Date.now())
  const withHeat = (id: string, animalId: string, daysFromToday: number, extra = {}) =>
    event(id, animalId, 1, {
      event_type: 'ai_insemination',
      event_date: new Date(Date.now() - 20 * 86400000).toISOString(),
      expected_next_heat: addDays(today(), daysFromToday),
      ...extra,
    })

  it('works the list out from the phone before the server answers', async () => {
    await markPulled()
    await phoneHas([withHeat('h1', 'a1', 2)])

    await store.fetchUpcoming()

    expect(store.upcoming.heats.map((e: any) => e.id)).toEqual(['h1'])
    expect(store.upcomingLoading).toBe(false)
  })

  it('the server’s list replaces it when nothing is unsent here', async () => {
    await markPulled()
    await phoneHas([withHeat('h1', 'a1', 2)])
    const answer = defer()
    api.get.mockImplementation((url: string) =>
      url === '/breeding-events/upcoming' ? answer.promise : new Promise(() => {})
    )

    await store.fetchUpcoming()
    answer.resolve({ data: { heats: [{ id: 'from-server' }] } })

    await vi.waitFor(() =>
      expect(store.upcoming.heats.map((e: any) => e.id)).toEqual(['from-server'])
    )
  })

  it('a dismiss not sent yet keeps the phone’s list: the alert does not come back', async () => {
    await markPulled()
    await phoneHas([withHeat('h1', 'a1', 2, { dismissed_at: NEWER })])
    await enqueue('breedingEvents', 'update', 'h1', { dismissed_at: NEWER })
    api.get.mockImplementation((url: string) =>
      url === '/breeding-events/upcoming'
        ? Promise.resolve({ data: { heats: [{ id: 'h1', animal_id: 'a1' }] } })
        : new Promise(() => {})
    )

    await store.fetchUpcoming()
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/breeding-events/upcoming', expect.anything())
    )
    await new Promise((r) => setTimeout(r, 20))

    expect(store.upcoming.heats).toEqual([])
  })

  it('late heifers (phase 34): off until the farm settings say on, then listed from the phone', async () => {
    await markPulled()
    const late = animal('h1', { dob: addDays(today(), -600) }) // ~19.7 months
    await phoneHas([], [late])

    // Settings never fetched: off
    await store.fetchUpcoming()
    expect(store.upcoming.heifersReady).toEqual([])

    // The farm has them on: the phone remembers it and lists her
    api.get.mockImplementation((url: string) =>
      url === '/breeding-alerts/settings'
        ? Promise.resolve({ data: { types: { heifer_ready: { enabled: true, days_ahead: 30 } } } })
        : new Promise(() => {})
    )
    await store.fetchUpcoming()
    await vi.waitFor(async () =>
      expect((await db.syncMeta.get('breedingHeifersOn'))?.value).toBe(true)
    )
    await store.fetchUpcoming()
    expect(store.upcoming.heifersReady.map((h: any) => h.animal_id)).toEqual(['h1'])
  })

  it('a dismiss queued while weak leaves the list at once', async () => {
    await markPulled()
    await phoneHas([withHeat('h1', 'a1', 2)])
    await store.fetchUpcoming()
    expect(store.upcoming.heats).toHaveLength(1)

    connection.value = 'weak'
    await store.dismissEvent('h1', 'heat')

    expect(store.upcoming.heats).toEqual([])
  })

  it('an offline heat dismiss keeps the same event’s preg check; the queue holds both types', async () => {
    await markPulled()
    await phoneHas([withHeat('h1', 'a1', 1, { expected_preg_check: addDays(today(), 3) })])
    connection.value = 'offline'
    await store.dismissEvent('h1', 'heat')

    expect(store.upcoming.heats).toEqual([])
    expect(store.upcoming.pregChecks.map((e: any) => e.id)).toEqual(['h1'])

    await store.dismissEvent('h1', 'preg_check')
    expect(store.upcoming.pregChecks).toEqual([])
    const queued = await db.syncQueue.where('id').equals('h1').toArray()
    expect(queued).toHaveLength(1)
    expect(queued[0].data.dismissed_alerts).toEqual(['heat', 'preg_check'])
  })

  it('Dismiss all sends at most 100 items per request (review fix)', async () => {
    await markPulled()
    const many = Array.from({ length: 130 }, (_, i) => withHeat(`m${i}`, 'a1', -5))
    await phoneHas(many)
    api.patch.mockResolvedValue({ data: { dismissed: 1 } })
    api.get.mockResolvedValue({ data: {} })
    await store.dismissBatch(many.map((e: any) => ({ id: e.id, alert_type: 'heat' })))
    const calls = api.patch.mock.calls.filter(
      (c: any[]) => c[0] === '/breeding-events/dismiss-batch'
    )
    expect(calls.map((c: any[]) => c[1].items.length)).toEqual([100, 30])
  })

  it('an old whole-event dismiss (dismissed_at) still hides every alert on the phone', async () => {
    await markPulled()
    await phoneHas([
      withHeat('h1', 'a1', 1, {
        expected_preg_check: addDays(today(), 3),
        dismissed_at: '2026-03-01T00:00:00Z',
      }),
    ])
    connection.value = 'offline'
    await store.fetchUpcoming()
    expect(store.upcoming.heats).toEqual([])
    expect(store.upcoming.pregChecks).toEqual([])
  })

  it('uses the farm’s own alert windows kept on the phone', async () => {
    connection.value = 'weak'
    await markPulled()
    await phoneHas([withHeat('h1', 'a1', 10)])

    await store.fetchUpcoming()
    expect(store.upcoming.heats).toEqual([])

    await db.syncMeta.put({ key: 'breedingAlertWindows', value: { heat: 14 } })
    await store.fetchUpcoming()
    expect(store.upcoming.heats.map((e: any) => e.id)).toEqual(['h1'])
  })

  it('remembers the windows from the farm’s alert settings when online', async () => {
    await markPulled()
    api.get.mockImplementation((url: string) =>
      url === '/breeding-alerts/settings'
        ? Promise.resolve({
            data: { types: { heat: { days_ahead: 3 }, overdue: { days_ahead: 10 } } },
          })
        : new Promise(() => {})
    )

    await store.fetchUpcoming()

    await vi.waitFor(async () =>
      expect((await db.syncMeta.get('breedingAlertWindows'))?.value).toEqual({
        heat: 3,
        overdue: 10,
      })
    )
  })

  it('weak signal: the settings are not asked for', async () => {
    connection.value = 'weak'
    await markPulled()
    await store.fetchUpcoming()
    expect(api.get).not.toHaveBeenCalled()
  })

  it('not allowed: no request and an empty list', async () => {
    useAuthStore().user = { id: 'w', role: 'worker', permissions: [] } as any
    await markPulled()
    await phoneHas([withHeat('h1', 'a1', 2)])
    store.upcoming.heats = [{ id: 'old' }] as any

    await store.fetchUpcoming()

    expect(store.upcoming.heats).toEqual([])
    expect(api.get).not.toHaveBeenCalled()
    expect(store.upcomingNotOnPhone).toBe(false)
  })

  it('unfinished download and no answer: not known, not "nothing due"', async () => {
    api.get.mockRejectedValue(noAnswer())

    await store.fetchUpcoming()

    expect(store.upcomingNotOnPhone).toBe(true)
    expect(store.upcomingCount).toBe(0)
    expect(store.upcomingLoading).toBe(false)
    expect(store.error).toBeNull()
  })

  it('a finished download with nothing due is simply empty', async () => {
    connection.value = 'weak'
    await markPulled()
    await store.fetchUpcoming()
    expect(store.upcomingNotOnPhone).toBe(false)
  })
})

describe('edit load (fetchOne)', () => {
  it('online: the server’s copy first, stored for later', async () => {
    api.get.mockResolvedValue({ data: { ...event('e1', 'a1', 1), registered_offspring: 2 } })

    const row = await store.fetchOne('e1')

    expect(row.registered_offspring).toBe(2)
    expect(api.get).toHaveBeenCalledWith('/breeding-events/e1', { timeout: 8000 })
    const stored = await db.breedingEvents.get('e1')
    expect(stored).toBeTruthy()
    expect(stored.registered_offspring).toBeUndefined()
  })

  it('not online: the phone’s copy at once, no request', async () => {
    connection.value = 'weak'
    await phoneHas([event('e1', 'a1', 1)])

    const row = await store.fetchOne('e1')

    expect(row.id).toBe('e1')
    expect(row.tag_number).toBe('T-a1')
    expect(api.get).not.toHaveBeenCalled()
  })

  it('the server does not answer: the phone’s copy', async () => {
    await phoneHas([event('e1', 'a1', 1)])
    api.get.mockRejectedValue(noAnswer())

    expect((await store.fetchOne('e1')).id).toBe('e1')
  })

  it('no answer and nothing on the phone: says it is not on the phone yet', async () => {
    api.get.mockRejectedValue(noAnswer())
    await expect(store.fetchOne('e1')).rejects.toBeInstanceOf(NotOnPhoneError)
  })

  it('a refusal with nothing on the phone is thrown as it is', async () => {
    api.get.mockRejectedValue(refused(404))
    await expect(store.fetchOne('e1')).rejects.toMatchObject({ response: { status: 404 } })
  })

  it('a change not sent yet is the base, not the server’s older copy', async () => {
    await phoneHas([event('e1', 'a1', 1, { notes: 'mine' })])
    await enqueue('breedingEvents', 'update', 'e1', { notes: 'mine' })
    api.get.mockResolvedValue({ data: event('e1', 'a1', 1, { notes: 'server' }) })

    expect((await store.fetchOne('e1')).notes).toBe('mine')
    expect((await db.breedingEvents.get('e1')).notes).toBe('mine')
  })

  it('not allowed: nothing is read or asked', async () => {
    useAuthStore().user = { id: 'w', role: 'worker', permissions: [] } as any
    await phoneHas([event('e1', 'a1', 1)])
    expect(await store.fetchOne('e1')).toBeNull()
    expect(api.get).not.toHaveBeenCalled()
  })
})

describe('lastCalvingDates', () => {
  it('gives each animal’s newest calving from the cached events', async () => {
    await phoneHas([
      event('c1', 'a1', 1, { event_type: 'calving' }),
      event('c2', 'a1', 9, { event_type: 'calving' }),
      event('c3', 'a2', 5, { event_type: 'calving' }),
      event('h', 'a2', 20),
    ])

    const dates = await store.lastCalvingDates()

    expect(dates.get('a1')).toBe('2026-03-09T08:00:00.000Z')
    expect(dates.get('a2')).toBe('2026-03-05T08:00:00.000Z')
  })

  it('not allowed: nothing', async () => {
    useAuthStore().user = { id: 'w', role: 'worker', permissions: [] } as any
    await phoneHas([event('c1', 'a1', 1, { event_type: 'calving' })])
    expect((await store.lastCalvingDates()).size).toBe(0)
  })
})

// ── Phase 29: the cached animal's last calving date ─────────────────────────────

describe('last calving date on the device', () => {
  const offline = () => {
    connection.value = 'offline'
    for (const m of [api.post, api.patch, api.delete]) m.mockRejectedValue(noAnswer())
  }
  const lastCalving = async (id: string) => (await db.animals.get(id))?.last_calving_date ?? null

  it('a calving logged without signal sets it at once (farm day); updated_at stays', async () => {
    await phoneHas([], [animal('a1', { last_calving_date: '2025-01-01' })])
    offline()
    await store.createEvent({
      animal_id: 'a1',
      event_type: 'calving',
      event_date: '2026-03-04T22:30:00.000Z', // 00:30 on the 5th, farm time
    })
    const a1 = await db.animals.get('a1')
    expect(a1.last_calving_date).toBe('2026-03-05')
    expect(a1.updated_at).toBe(OLD)
  })

  it('an older calving, or a heat, changes nothing', async () => {
    await phoneHas([], [animal('a1', { last_calving_date: '2026-03-10' })])
    offline()
    await store.createEvent({
      animal_id: 'a1',
      event_type: 'calving',
      event_date: '2026-01-01T08:00:00.000Z',
    })
    await store.createEvent({
      animal_id: 'a1',
      event_type: 'heat_observed',
      event_date: '2026-03-20T08:00:00.000Z',
    })
    expect(await lastCalving('a1')).toBe('2026-03-10')
  })

  it('an offline date edit and delete recompute it from the cached events', async () => {
    await phoneHas(
      [
        event('e1', 'a1', 1, { event_type: 'calving' }),
        event('e2', 'a1', 9, { event_type: 'calving' }),
      ],
      [animal('a1', { last_calving_date: '2026-03-09' })]
    )
    offline()
    await store.updateEvent('e2', { event_date: '2026-03-12T08:00:00.000Z' })
    expect(await lastCalving('a1')).toBe('2026-03-12')
    await store.deleteEvent('e2')
    expect(await lastCalving('a1')).toBe('2026-03-01')
    await store.deleteEvent('e1')
    expect(await lastCalving('a1')).toBeNull()
  })
})
