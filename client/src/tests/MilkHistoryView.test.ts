import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises as flushVue } from '@vue/test-utils'

// fake-indexeddb answers on real timers, so promises alone are not enough
const flushPromises = async () => {
  await new Promise((r) => setTimeout(r, 40))
  await flushVue()
}

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useRoute: () => ({ query: {} }),
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}))

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), delete: vi.fn() },
}))

const toastShow = vi.hoisted(() => vi.fn())
vi.mock('../composables/useToast', () => ({
  useToast: () => ({ show: toastShow }),
}))

import MilkHistoryView from '../views/MilkHistoryView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import { createPinia, setActivePinia } from 'pinia'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'

/** Saves get the 8 s write limit (and a cancel signal) from writeThrough. */
const WRITE_CONFIG = expect.objectContaining({ timeout: 8000 })

const api = _api as unknown as MockedApi

// ── Helpers ──────────────────────────────────────────────────────────────────

const stubs = {
  AppHeader: { template: '<div class="app-header"><slot /></div>' },
  AnimalSearchDropdown: {
    template: '<div class="cow-search-dropdown" />',
    props: ['modelValue', 'placeholder', 'sexFilter'],
  },
}

function makeRecord(id, overrides = {}) {
  return {
    id,
    animal_id: `cow-${id}`,
    tag_number: `C-${id}`,
    animal_name: `Cow ${id}`,
    recorded_by: 'user-1',
    recorded_by_name: 'Admin',
    session: 'morning',
    litres: 10.5,
    recording_date: '2026-02-15',
    session_time: '06:30',
    milk_discarded: false,
    discard_reason: null,
    ...overrides,
  }
}

function mockApiResponse(records, total) {
  api.get.mockImplementation((url) => {
    if (url === '/milk-taken-out') return Promise.resolve({ data: [] })
    if (url === '/milk-records/recorders') {
      return Promise.resolve({ data: [{ id: 'user-1', full_name: 'Admin' }] })
    }
    return Promise.resolve({ data: { data: records, total } })
  })
}

function createWrapper() {
  return mount(MilkHistoryView, { global: { stubs } })
}

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  setActivePinia(createPinia())
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

afterEach(() => destroyListeners())

// ── Tests ────────────────────────────────────────────────────────────────────

describe('MilkHistoryView', () => {
  it('renders record list from API', async () => {
    const records = [makeRecord('1'), makeRecord('2'), makeRecord('3')]
    mockApiResponse(records, 3)

    const wrapper = createWrapper()
    await flushPromises()

    const cards = wrapper.findAll('.milk-record-card')
    expect(cards.length).toBe(3)
  })

  it('shows empty state when no records', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.empty-state').exists()).toBe(true)
    expect(wrapper.text()).toContain('milkHistory.noRecords')
  })

  it('offline, notes that history before the kept window is not on the phone', async () => {
    await db.syncMeta.put({ key: 'pullWindows', value: { milkRecords: { from: '2999-01-01' } } })
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: 'x' })
    connection.value = 'offline'

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.offline-note').text()).toContain('milkHistory.offlinePartial')
  })

  it('merges only queued (unsent) local records into page 1', async () => {
    const today = new Date().toISOString().slice(0, 10)
    await db.animals.put({ id: 'cow-u1', tag_number: 'C-u1' })
    await db.milkRecords.put(makeRecord('u1', { recording_date: today }))
    await db.syncQueue.bulkAdd([
      { entityType: 'milkRecords', action: 'create', id: 'u1' },
      { entityType: 'milkRecords', action: 'update', id: 'on-page-2' },
    ] as any)
    mockApiResponse([makeRecord('1')], 1)

    const wrapper = createWrapper()
    // Wait for the state, not a fixed time (the card's own reads share the database)
    await vi.waitFor(
      async () => {
        await flushVue()
        expect(wrapper.findAll('.milk-record-card').length).toBe(2)
      },
      { timeout: 5000, interval: 10 }
    )
  })

  it('online, shows no offline note', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.offline-note').exists()).toBe(false)
  })

  it('shows summary bar when records exist', async () => {
    const records = [makeRecord('1', { litres: 10.5 }), makeRecord('2', { litres: 8.0 })]
    mockApiResponse(records, 2)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.summary-bar').exists()).toBe(true)
  })

  it('shows pagination when records exist', async () => {
    const records = [makeRecord('1')]
    mockApiResponse(records, 30) // total > page size

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.pagination-bar').exists()).toBe(true)
  })

  it('hides pagination when no records', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.pagination-bar').exists()).toBe(false)
  })

  it('passes sort, order, from, to params to API', async () => {
    mockApiResponse([], 0)

    createWrapper()
    await flushPromises()

    const milkCall = api.get.mock.calls.find((c) => c[0] === '/milk-records')
    expect(milkCall).toBeTruthy()
    expect(milkCall[1].params).toMatchObject({
      sort: 'recording_date',
      order: 'desc',
      page: 1,
      limit: 20,
    })
    expect(milkCall[1].params).toHaveProperty('from')
    expect(milkCall[1].params).toHaveProperty('to')
  })

  it('renders date range inputs', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('#milk-history-from').exists()).toBe(true)
    expect(wrapper.find('#milk-history-to').exists()).toBe(true)
  })

  it('renders search input', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.search-input-wrap').exists()).toBe(true)
  })

  it('renders advanced filters toggle', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.advanced-toggle').exists()).toBe(true)
  })

  it('shows advanced filters panel when toggled', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.advanced-filters').exists()).toBe(false)

    await wrapper.find('.advanced-toggle').trigger('click')
    expect(wrapper.find('.advanced-filters').exists()).toBe(true)
  })

  it('shows session chips inside advanced filters', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('.advanced-toggle').trigger('click')

    // 4 session chips: All + morning + afternoon + evening
    const chips = wrapper.findAll('.advanced-filters .chip')
    expect(chips.length).toBeGreaterThanOrEqual(4)
  })

  it('shows discarded records with indicator', async () => {
    const records = [makeRecord('1', { milk_discarded: true, discard_reason: 'test' })]
    mockApiResponse(records, 1)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.card-discarded').exists()).toBe(true)
    expect(wrapper.find('.discarded-badge').exists()).toBe(true)
  })

  it('shows loading state initially', async () => {
    // Hang the promise so loading stays true
    api.get.mockReturnValue(new Promise(() => {}))

    const wrapper = createWrapper()
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.spinner').exists()).toBe(true)
  })

  it('fetches recorders on mount', async () => {
    mockApiResponse([], 0)

    createWrapper()
    await flushPromises()

    const recorderCall = api.get.mock.calls.find((c) => c[0] === '/milk-records/recorders')
    expect(recorderCall).toBeTruthy()
  })

  it('uses animal_id (not cow_id) as the filter param when an animal is selected', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    // Simulate selecting an animal via the AnimalSearchDropdown
    ;(wrapper.vm as any).animalFilter = 'animal-xyz'
    await flushPromises()

    const milkCall = api.get.mock.calls
      .slice()
      .reverse()
      .find((c) => c[0] === '/milk-records')
    expect(milkCall).toBeTruthy()
    expect(milkCall[1].params.animal_id).toBe('animal-xyz')
    expect(milkCall[1].params.cow_id).toBeUndefined()
  })

  it('refetches with an ISO from date once a dd/mm/yyyy date is typed', async () => {
    mockApiResponse([], 0)
    const wrapper = createWrapper()
    await flushPromises()
    api.get.mockClear()

    await wrapper.find('#milk-history-from').setValue('01/02/2026')
    await flushPromises()

    const listCall = api.get.mock.calls.find(([url]) => url === '/milk-records')
    expect(listCall[1].params.from).toBe('2026-02-01')
  })

  it('leaves out an empty from date instead of sending from= (the API rejects it)', async () => {
    mockApiResponse([], 0)
    const wrapper = createWrapper()
    await flushPromises()
    api.get.mockClear()

    await wrapper.find('#milk-history-from').setValue('')
    await flushPromises()

    const listCall = api.get.mock.calls.find(([url]) => url === '/milk-records')
    expect(listCall[1].params).not.toHaveProperty('from', '')
    expect(listCall[1].params.from).toBeUndefined()
  })

  // ─── Delete (Phase 20G) ────────────────────────────────────────────────────

  async function loginAs(user) {
    const { useAuthStore } = await import('../stores/auth')
    useAuthStore().user = user
  }
  const worker = { id: 'user-2', role: 'worker', permissions: ['can_record_milk'] }

  it('shows the bin only on records the worker recorded; an admin sees it on all', async () => {
    mockApiResponse([makeRecord('1', { recorded_by: 'user-2' }), makeRecord('2')], 2)
    await loginAs(worker)
    const wrapper = createWrapper()
    await flushPromises()
    const bins = wrapper.findAll('.milk-record-card').map((c) => c.find('.delete-btn').exists())
    expect(bins).toEqual([true, false])

    await loginAs({ id: 'user-9', role: 'admin', permissions: [] })
    await flushPromises()
    expect(wrapper.findAll('.delete-btn').length).toBe(2)
  })

  it('a worker without can_record_milk sees no bin, even on own records', async () => {
    mockApiResponse([makeRecord('1', { recorded_by: 'user-2' })], 1)
    await loginAs({ ...worker, permissions: [] })
    const wrapper = createWrapper()
    await flushPromises()
    expect(wrapper.find('.delete-btn').exists()).toBe(false)
  })

  it('a record still queued offline shows the bin to the worker who queued it', async () => {
    const today = new Date().toISOString().slice(0, 10)
    await db.animals.put({ id: 'cow-q1', tag_number: 'C-q1' })
    await db.milkRecords.put({
      ...makeRecord('q1', { recording_date: today }),
      recorded_by: undefined,
    })
    await db.syncQueue.add({
      id: 'q1',
      entityType: 'milkRecords',
      action: 'create',
      userId: 'user-2',
    } as any)
    mockApiResponse([], 0)
    await loginAs(worker)
    const wrapper = createWrapper()
    await flushPromises()
    expect(wrapper.findAll('.milk-record-card').length).toBe(1)
    expect(wrapper.find('.delete-btn').exists()).toBe(true)
  })

  it('confirm deletes through the store and removes the card', async () => {
    mockApiResponse([makeRecord('1'), makeRecord('2')], 2)
    // After the delete the page is read again: the server no longer lists the record
    api.delete.mockImplementation(async () => {
      mockApiResponse([makeRecord('2')], 1)
      return { data: {} }
    })
    await loginAs({ id: 'user-1', role: 'admin', permissions: [] })
    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.findAll('.delete-btn')[0].trigger('click')
    expect(wrapper.find('.dialog').exists()).toBe(true)
    await wrapper.find('.dialog .btn-danger').trigger('click')
    await flushPromises()

    expect(api.delete).toHaveBeenCalledWith('/milk-records/1', WRITE_CONFIG)
    expect(wrapper.findAll('.milk-record-card').length).toBe(1)
    expect(wrapper.find('.dialog').exists()).toBe(false)
    expect(toastShow).toHaveBeenCalledWith('milkHistory.deleted', 'success')
  })

  it('cancel does nothing', async () => {
    mockApiResponse([makeRecord('1')], 1)
    await loginAs({ id: 'user-1', role: 'admin', permissions: [] })
    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('.delete-btn').trigger('click')
    await wrapper.find('.dialog .btn-secondary').trigger('click')
    await flushPromises()

    expect(api.delete).not.toHaveBeenCalled()
    expect(wrapper.findAll('.milk-record-card').length).toBe(1)
  })

  it('an error shows a toast and keeps the card', async () => {
    mockApiResponse([makeRecord('1')], 1)
    api.delete.mockRejectedValue({
      response: { status: 403, data: { error: 'Not authorised to delete this record' } },
    })
    await loginAs({ id: 'user-1', role: 'admin', permissions: [] })
    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('.delete-btn').trigger('click')
    await wrapper.find('.dialog .btn-danger').trigger('click')
    await flushPromises()

    expect(wrapper.findAll('.milk-record-card').length).toBe(1)
    expect(toastShow).toHaveBeenCalledWith(expect.any(String), 'error')
  })
})

// Phase 23: rows kept on the phone have no server-joined names; the cards fill them in
describe('MilkHistoryView — records kept on the phone show the cow', () => {
  const offline = async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: 'x' })
    connection.value = 'offline'
  }
  const bare = (id: string, over = {}) => ({
    id,
    animal_id: 'cow-a',
    session: 'afternoon',
    litres: 9,
    recording_date: new Date().toISOString().slice(0, 10),
    ...over,
  })

  it('offline: the card shows the tag and name from the herd on the phone', async () => {
    await db.animals.put({ id: 'cow-a', tag_number: '2036', name: '20036' })
    await db.milkRecords.put(bare('m1'))
    await offline()

    const wrapper = createWrapper()
    await flushPromises()

    const card = wrapper.find('.milk-record-card')
    expect(card.text()).toContain('2036')
    expect(card.text()).toContain('20036')
  })

  it('offline: a tag search finds a record kept on the phone', async () => {
    await db.animals.bulkPut([
      { id: 'cow-a', tag_number: '2036' },
      { id: 'cow-b', tag_number: '1703' },
    ])
    await db.milkRecords.bulkPut([bare('m1'), bare('m2', { animal_id: 'cow-b' })])
    await offline()
    const wrapper = createWrapper()
    await flushPromises()
    expect(wrapper.findAll('.milk-record-card')).toHaveLength(2)

    await wrapper.find('.search-input-wrap input').setValue('2036')
    await new Promise((r) => setTimeout(r, 400))
    await flushPromises()

    const cards = wrapper.findAll('.milk-record-card')
    expect(cards).toHaveLength(1)
    expect(cards[0].text()).toContain('2036')
  })

  it('a cow that is gone from the phone reads "Unknown cow" while the herd is not whole', async () => {
    await db.milkRecords.put(bare('m1', { animal_id: 'deleted' }))
    connection.value = 'offline'

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.milk-record-card').text()).toContain('milkHistory.unknownAnimal')
  })

  it('online: an unsent record merged in shows its tag and the worker who queued it', async () => {
    await db.animals.put({ id: 'cow-a', tag_number: '2204' })
    await db.milkRecords.put(bare('u1'))
    await db.syncQueue.add({
      entityType: 'milkRecords',
      action: 'create',
      id: 'u1',
      userId: 'user-7',
      userName: 'Kirslee',
    } as any)
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    const card = wrapper.find('.milk-record-card')
    expect(card.text()).toContain('2204')
    // The recorder line only renders with a name (i18n keys are not translated in tests)
    expect(card.find('.card-meta').exists()).toBe(true)
  })

  it('offline: my own records show my name as recorder', async () => {
    const { useAuthStore } = await import('../stores/auth')
    useAuthStore().user = { id: 'me', full_name: 'Janco', role: 'admin', permissions: [] } as any
    await db.animals.put({ id: 'cow-a', tag_number: '2036' })
    await db.milkRecords.put(bare('m1', { recorded_by: 'me' }))
    await offline()

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.milk-record-card').find('.card-meta').exists()).toBe(true)
  })
})
