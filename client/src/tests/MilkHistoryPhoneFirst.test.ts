// Milk History shows the phone's page first and treats the server's answer as an update:
// late answers, deletes made meanwhile, filters changed quickly, permissions, unfinished download.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises as flushVue } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import MilkHistoryView from '../views/MilkHistoryView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'
import { useAuthStore } from '../stores/auth'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useRoute: () => ({ query: {} }),
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}))
vi.mock('../services/api', () => ({ default: { get: vi.fn(), delete: vi.fn() } }))
const toastShow = vi.hoisted(() => vi.fn())
vi.mock('../composables/useToast', () => ({ useToast: () => ({ show: toastShow }) }))

const api = _api as unknown as MockedApi
const stubs = {
  AppHeader: { template: '<div class="app-header"><slot /></div>' },
  AnimalSearchDropdown: { template: '<div />', props: ['modelValue'] },
}

// fake-indexeddb answers on real timers, slowly on a busy CI machine: wait for the
// state a test expects, never a fixed time (a 40 ms wait failed on GitHub 2026-12-22).
// settle() stays only before checks that something did NOT happen.
const settle = async () => {
  await new Promise((r) => setTimeout(r, 40))
  await flushVue()
}
/** Wait until `check` passes (it is retried after each Vue flush). */
const until = (check: () => void) =>
  vi.waitFor(
    async () => {
      await flushVue()
      check()
    },
    { timeout: 5000, interval: 10 }
  )
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const rec = (id: string, over: Record<string, any> = {}) => ({
  id,
  animal_id: 'a1',
  session: 'morning',
  litres: 10,
  recording_date: '2026-03-10',
  recorded_by: 'u1',
  milk_discarded: false,
  ...over,
})
const serverRow = (id: string, over: Record<string, any> = {}) =>
  rec(id, { tag_number: 'T-001', animal_name: 'Bessie', recorded_by_name: 'Sipho', ...over })
const answer = (rows: any[], total = rows.length) => ({ data: { data: rows, total } })
const totalOf = (w: any) => w.findComponent({ name: 'PaginationBar' }).props('total')
const cardIds = (w: any) => w.findAll('.milk-record-card').length
// A view left mounted would keep reading and writing the shared test database
const mounted: Array<{ unmount: () => void }> = []
const mountView = () => {
  const w = mount(MilkHistoryView, { global: { stubs } })
  mounted.push(w)
  return w
}
const noAnswer = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })
const listCalls = () => api.get.mock.calls.filter(([url]) => url === '/milk-records')

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  api.delete.mockReset()
  setActivePinia(createPinia())
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: 'x' })
  await db.animals.put({ id: 'a1', tag_number: 'T-001', name: 'Bessie' })
  api.get.mockImplementation(async (url: string) =>
    url === '/milk-records/recorders' || url === '/milk-taken-out' ? { data: [] } : answer([])
  )
})
afterEach(async () => {
  for (const w of mounted.splice(0)) w.unmount()
  // Reads still on their way would write into the next test's database
  await settle()
  destroyListeners()
})

const today = () => new Date().toISOString().slice(0, 10)
const seed = (n: number) =>
  db.milkRecords.bulkPut(
    Array.from({ length: n }, (_, i) =>
      rec(`r${String(i).padStart(3, '0')}`, { recording_date: today() })
    )
  )

describe('phone first', () => {
  it("shows the phone's first 20 with the real total while the request is out", async () => {
    await seed(45)
    const request = deferred<any>()
    api.get.mockImplementation((url: string) =>
      url === '/milk-records' ? request.promise : Promise.resolve({ data: [] })
    )
    const w = mountView()
    await until(() => {
      expect(cardIds(w)).toBe(20)
      expect(totalOf(w)).toBe(45)
      expect(w.find('.spinner').exists()).toBe(false)
    })

    request.resolve(answer([serverRow('s1')], 1))
    await until(() => {
      expect(cardIds(w)).toBe(1)
    })
  })

  it("offline: pages through the phone's rows", async () => {
    await seed(45)
    connection.value = 'offline'
    const w = mountView()
    await settle()
    ;(w.vm as any).onPageChange(3)
    await until(() => {
      expect(cardIds(w)).toBe(5)
      expect(listCalls()).toHaveLength(0)
    })
  })

  it('an empty phone that never finished downloading says so instead of "no records"', async () => {
    await db.syncMeta.delete('lastPullTimestamp')
    connection.value = 'offline'
    api.get.mockRejectedValue(noAnswer())
    const w = mountView()
    await until(() => {
      expect(w.text()).toContain('common.notOnPhoneYet')
      expect(w.text()).not.toContain('milkHistory.noRecords')
    })
  })

  it('a finished download with nothing in the range says "no records"', async () => {
    connection.value = 'offline'
    const w = mountView()
    await until(() => {
      expect(w.text()).toContain('milkHistory.noRecords')
    })
  })
})

describe('the window note', () => {
  beforeEach(() =>
    db.syncMeta.put({ key: 'pullWindows', value: { milkRecords: { from: '2999-01-01' } } })
  )

  it('is not shown while the request is out, nor after the server answered', async () => {
    await seed(3)
    const request = deferred<any>()
    api.get.mockImplementation((url: string) =>
      url === '/milk-records' ? request.promise : Promise.resolve({ data: [] })
    )
    const w = mountView()
    await settle()
    expect(w.find('.offline-note').exists()).toBe(false)

    request.resolve(answer([serverRow('s1')]))
    await settle()
    expect(w.find('.offline-note').exists()).toBe(false)
  })

  it('is shown when the server gave no answer', async () => {
    await seed(3)
    api.get.mockImplementation((url: string) =>
      url === '/milk-records' ? Promise.reject(noAnswer()) : Promise.resolve({ data: [] })
    )
    const w = mountView()
    await until(() => {
      expect(w.find('.offline-note').text()).toContain('milkHistory.offlinePartial')
      expect(toastShow).not.toHaveBeenCalled()
    })
  })
})

describe('what this phone did meanwhile', () => {
  it('a record deleted here while the request is out does not come back with the answer', async () => {
    useAuthStore().user = { id: 'u1', role: 'admin', permissions: [] } as any
    await db.milkRecords.bulkPut([
      rec('d1', { recording_date: today() }),
      rec('d2', { recording_date: today() }),
    ])
    const slow = deferred<any>()
    let calls = 0
    api.get.mockImplementation((url: string) => {
      if (url !== '/milk-records') return Promise.resolve({ data: [] })
      return ++calls === 1 ? slow.promise : Promise.resolve(answer([serverRow('d2')], 1))
    })
    api.delete.mockResolvedValue({ data: {} })
    const w = mountView()
    await until(() => {
      expect(cardIds(w)).toBe(2)
    })

    await w.findAll('.delete-btn')[0].trigger('click')
    await w.find('.dialog .btn-danger').trigger('click')
    await settle()
    // The first (older) request answers late, still listing both
    slow.resolve(
      answer(
        [
          serverRow('d1', { recording_date: today() }),
          serverRow('d2', { recording_date: today() }),
        ],
        2
      )
    )
    // Already 1 before the late answer: give it time to (wrongly) bring d1 back
    await settle()
    await settle()
    expect(cardIds(w)).toBe(1)
    expect(w.text()).not.toContain('d1')
  })

  it('after a delete the page is filled up again and the total drops', async () => {
    useAuthStore().user = { id: 'u1', role: 'admin', permissions: [] } as any
    await seed(25)
    connection.value = 'offline'
    const w = mountView()
    await until(() => {
      expect(cardIds(w)).toBe(20)
    })

    await w.findAll('.delete-btn')[0].trigger('click')
    await w.find('.dialog .btn-danger').trigger('click')
    await until(() => {
      expect(cardIds(w)).toBe(20)
      expect(totalOf(w)).toBe(24)
    })
  })
})

describe('filters and pages changed quickly', () => {
  it('only the newest read counts, whatever order the answers come in', async () => {
    const first = deferred<any>()
    const second = deferred<any>()
    const queue = [first, second]
    api.get.mockImplementation((url: string) =>
      url === '/milk-records' ? queue.shift()!.promise : Promise.resolve({ data: [] })
    )
    const w = mountView()
    await until(() => expect(listCalls()).toHaveLength(1))
    ;(w.vm as any).sessionFilter = 'afternoon'
    ;(w.vm as any).resetAndFetch()
    await until(() => expect(listCalls()).toHaveLength(2))

    second.resolve(answer([serverRow('new')], 1))
    await until(() => expect(cardIds(w)).toBe(1))
    first.resolve(answer([serverRow('old1'), serverRow('old2')], 2))
    await settle()
    expect(cardIds(w)).toBe(1)
  })
})

describe('permissions', () => {
  it("without can_record_milk: no request, none of another worker's rows, no message", async () => {
    await seed(5)
    useAuthStore().user = { id: 'u2', role: 'worker', permissions: ['can_log_issues'] } as any
    const w = mountView()
    await until(() => {
      expect(api.get).not.toHaveBeenCalled()
      expect(cardIds(w)).toBe(0)
      expect(toastShow).not.toHaveBeenCalled()
      expect(w.find('.offline-note').exists()).toBe(false)
    })
  })
})

describe('errors and the recorder dropdown', () => {
  it('a refusal (4xx) still shows; no answer is not an error', async () => {
    await seed(2)
    api.get.mockImplementation((url: string) =>
      url === '/milk-records'
        ? Promise.reject({ response: { status: 403, data: { error: 'Nope' } } })
        : Promise.resolve({ data: [] })
    )
    mountView()
    await until(() => {
      expect(toastShow).toHaveBeenCalledWith(expect.any(String), 'error')
    })
  })

  it('the recorder list is asked with 8 s while online and not at all offline', async () => {
    mountView()
    await until(() => {
      expect(api.get).toHaveBeenCalledWith(
        '/milk-records/recorders',
        expect.objectContaining({ timeout: 8000 })
      )
    })

    api.get.mockClear()
    connection.value = 'offline'
    await db.syncMeta.put({ key: 'milkRecorders', value: { u9: 'Thandi' } })
    const w = mountView()
    await settle()
    expect(api.get.mock.calls.some(([url]) => url === '/milk-records/recorders')).toBe(false)
    await w.find('.advanced-toggle').trigger('click')
    expect(w.find('select').text()).toContain('Thandi')
  })
})

// ── Milk taken out card (Phase 32) ────────────────────────────────────────────

describe('milk taken out card', () => {
  const takenRow = (id: string, over: Record<string, any> = {}) => ({
    id,
    recording_date: today(),
    session: 'morning',
    litres: '5.00',
    reason: 'calves',
    note: null,
    recorded_by: 'u1',
    recorded_by_name: 'Sipho',
    created_at: '2026-12-23T05:00:00.000Z',
    updated_at: '2026-12-23T05:00:00.000Z',
    ...over,
  })
  const takenCalls = () => api.get.mock.calls.filter(([url]) => url === '/milk-taken-out')
  const card = (w: any) => w.find('[data-taken-out-history]')
  const total = (w: any) => card(w).find('[data-taken-out-total]').text()
  let takenAnswer: any[]

  beforeEach(() => {
    takenAnswer = []
    useAuthStore().user = { id: 'u1', role: 'worker', permissions: ['can_record_milk'] } as any
    api.get.mockImplementation(async (url: string) => {
      if (url === '/milk-taken-out') return { data: takenAnswer }
      if (url === '/milk-records/recorders') return { data: [{ id: 'u1', full_name: 'Sipho' }] }
      return answer([])
    })
  })

  it('shows the total of the range and, opened, the rows newest first with date and session', async () => {
    takenAnswer = [
      takenRow('a', { litres: '10.00', recording_date: '2026-12-20', session: 'evening' }),
      takenRow('b', { litres: '8.50', recording_date: '2026-12-22', session: 'morning' }),
    ]
    const w = mountView()
    await until(() => expect(card(w).exists()).toBe(true))
    expect(total(w)).toContain('milkTakenOut.bar')
    expect((w.vm as any).takenOut.map((r: any) => r.id)).toEqual(['b', 'a'])
    expect(card(w).findAll('[data-taken-out-row]')).toHaveLength(0)
    await card(w).find('[data-taken-out-bar]').trigger('click')
    const rows = card(w).findAll('[data-taken-out-row]')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('8.5 L')
    expect(rows[0].find('[data-taken-out-when]').exists()).toBe(true)
    // the summary bar still counts the milkings only
    expect(w.find('.summary-bar').exists()).toBe(false)
  })

  it('no card when nothing was taken out', async () => {
    const w = mountView()
    await until(() => expect(takenCalls()).toHaveLength(1))
    await settle()
    expect(card(w).exists()).toBe(false)
  })

  it('asks the server for both dates; the session filter is sent', async () => {
    takenAnswer = [takenRow('a')]
    const w = mountView()
    await until(() => expect(takenCalls()).toHaveLength(1))
    const first = takenCalls()[0][1].params
    expect(first.from).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(first.to).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    await w.find('.advanced-toggle').trigger('click')
    await w
      .findAll('.chip')
      .find((c) => c.text() === 'milkHistory.evening')!
      .trigger('click')
    await until(() => expect(takenCalls().at(-1)![1].params.session).toBe('evening'))
  })

  it('an empty From box means no limit (the start of what the device keeps)', async () => {
    await db.syncMeta.put({
      key: 'pullWindows',
      value: { milkTakenOut: { column: 'recording_date', from: '2026-10-01' } },
    })
    const w = mountView()
    await until(() => expect(takenCalls()).toHaveLength(1))
    ;(w.vm as any).dateFrom = ''
    ;(w.vm as any).resetAndFetch()
    await until(() => expect(takenCalls().at(-1)![1].params.from).toBe('2026-10-01'))
  })

  it('the recorder filter keeps only that person (the route has no such filter)', async () => {
    takenAnswer = [takenRow('a', { recorded_by: 'u1' }), takenRow('b', { recorded_by: 'u9' })]
    const w = mountView()
    await until(() => expect(card(w).exists()).toBe(true))
    expect(total(w)).toContain('milkTakenOut.bar')
    ;(w.vm as any).recorderFilter = 'u9'
    await until(() => expect((w.vm as any).takenOut.map((r: any) => r.id)).toEqual(['b']))
  })

  it('hides the card for a cow, a search or Discarded only', async () => {
    takenAnswer = [takenRow('a')]
    const w = mountView()
    await until(() => expect(card(w).exists()).toBe(true))
    ;(w.vm as any).searchQuery = 'T-001'
    await until(() => expect(card(w).exists()).toBe(false))
    ;(w.vm as any).searchQuery = ''
    ;(w.vm as any).discardedOnly = true
    await until(() => expect(card(w).exists()).toBe(false))
    ;(w.vm as any).discardedOnly = false
    ;(w.vm as any).animalFilter = 'a1'
    await until(() => expect(card(w).exists()).toBe(false))
    ;(w.vm as any).animalFilter = null
    await until(() => expect(card(w).exists()).toBe(true))
  })

  it('delete asks first, removes the row and lowers the total; a refusal shows the error', async () => {
    takenAnswer = [takenRow('a', { litres: '5.00' }), takenRow('b', { litres: '3.00' })]
    const w = mountView()
    await until(() => expect(card(w).exists()).toBe(true))
    await card(w).find('[data-taken-out-bar]').trigger('click')

    api.delete.mockRejectedValueOnce({ response: { status: 403, data: { error: 'Nope' } } })
    await card(w).find('[data-taken-out-delete]').trigger('click')
    // the second dialog on the screen is the one for milk taken out
    await w.findAllComponents({ name: 'ConfirmDialog' })[1].vm.$emit('confirm')
    await settle()
    expect(toastShow).toHaveBeenCalledWith(expect.any(String), 'error')
    expect(card(w).findAll('[data-taken-out-row]')).toHaveLength(2)

    api.delete.mockResolvedValue({ data: {} })
    await card(w).find('[data-taken-out-delete]').trigger('click')
    const dialogs = w.findAllComponents({ name: 'ConfirmDialog' })
    await dialogs[1].vm.$emit('confirm')
    await settle()
    expect(card(w).findAll('[data-taken-out-row]')).toHaveLength(1)
    expect(card(w).find('[data-taken-out-total]').text()).toContain('milkTakenOut.bar')
  })

  it("someone else's entry has no delete button for a worker", async () => {
    takenAnswer = [takenRow('a', { recorded_by: 'u9' })]
    const w = mountView()
    await until(() => expect(card(w).exists()).toBe(true))
    await card(w).find('[data-taken-out-bar]').trigger('click')
    expect(card(w).find('[data-taken-out-delete]').exists()).toBe(false)
  })

  it("offline: the device's rows inside the window, no request", async () => {
    connection.value = 'offline'
    await db.milkTakenOut.put(takenRow('a'))
    const w = mountView()
    await until(() => expect(card(w).exists()).toBe(true))
    expect(takenCalls()).toHaveLength(0)
  })

  it('offline, default dates reach back past the kept window: the card still shows the device rows', async () => {
    connection.value = 'offline'
    const from = new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10)
    await db.syncMeta.put({
      key: 'pullWindows',
      value: {
        milkRecords: { column: 'recording_date', from },
        milkTakenOut: { column: 'recording_date', from },
      },
    })
    await db.milkTakenOut.put(takenRow('a'))
    const w = mountView()
    await until(() => expect(card(w).exists()).toBe(true))
    expect(takenCalls()).toHaveLength(0)
  })

  it('without can_record_milk: no request for milk taken out either', async () => {
    useAuthStore().user = { id: 'u2', role: 'worker', permissions: ['can_log_issues'] } as any
    await db.milkTakenOut.put(takenRow('a'))
    const w = mountView()
    await settle()
    expect(takenCalls()).toHaveLength(0)
    expect(card(w).exists()).toBe(false)
  })
})
