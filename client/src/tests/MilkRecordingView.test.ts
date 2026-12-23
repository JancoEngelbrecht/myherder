import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

const mockPhoneTreatments: any[] = []

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}))

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

vi.mock('../services/syncManager', async () => {
  const { ref, computed } = await import('vue')
  const connection = ref('online')
  return {
    connection,
    isOnline: computed(() => connection.value === 'online'),
    animalsVersion: ref(0),
    milkVersion: ref(0),
    pendingCount: ref(0),
    isSyncing: ref(false),
    lastSyncTime: ref(null),
    failedItems: ref([]),
    conflicts: ref([]),
    waitingItems: ref([]),
    MAX_ATTEMPTS: 5,
    WRITE_TIMEOUT_MS: 8000,
    noteUnreachable: vi.fn(),
    hasPending: vi.fn().mockResolvedValue(false),
    dismissConflict: vi.fn(),
    clearConflicts: vi.fn(),
    sync: vi.fn(),
    initialSync: vi.fn(),
    getPending: vi.fn().mockResolvedValue([]),
    init: vi.fn(),
    destroyListeners: vi.fn(),
    isOfflineError: vi.fn().mockReturnValue(false),
    enqueue: vi.fn(),
    dequeueByEntityId: vi.fn(),
    cacheServerRows: vi.fn().mockResolvedValue(undefined),
    replaceFromServer: vi.fn().mockResolvedValue(undefined),
    offlineWindowFrom: vi.fn().mockResolvedValue(null),
    queuedChanges: vi.fn().mockResolvedValue({ ids: new Set(), deleted: new Set() }),
  }
})

vi.mock('../db/indexedDB', () => ({
  default: {
    animals: { toArray: vi.fn().mockResolvedValue([]), bulkPut: vi.fn(), put: vi.fn() },
    milkRecords: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkPut: vi.fn(),
      put: vi.fn(),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({
          and: vi.fn().mockReturnValue({
            toArray: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    },
    // Treatments kept on this phone: the view reads active milk withdrawals from them
    treatments: {
      toArray: vi.fn().mockResolvedValue([]),
      filter: vi.fn((fn: (t: any) => boolean) => ({
        toArray: async () => mockPhoneTreatments.filter(fn),
      })),
    },
    featureFlags: { toArray: vi.fn().mockResolvedValue([]), put: vi.fn() },
    syncQueue: { toArray: vi.fn().mockResolvedValue([]) },
    syncMeta: { get: vi.fn().mockResolvedValue({ value: '2026-12-17T10:00:00Z' }), put: vi.fn() },
  },
}))

import MilkRecordingView from '../views/MilkRecordingView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import { createPinia, setActivePinia } from 'pinia'
import { animalsVersion, connection, isOfflineError } from '../services/syncManager'
import db from '../db/indexedDB'

const api = _api as unknown as MockedApi

// ── Helpers ──────────────────────────────────────────────────────────────────

const stubs = {
  AppHeader: { template: '<div class="app-header"><slot /></div>' },
  SearchInput: { template: '<input class="search-input" />' },
  MilkEntryCard: {
    template: '<div class="milk-entry-card" />',
    props: ['cow', 'record', 'syncStatus', 'onWithdrawal', 'withdrawalUntil', 'duplicateSample'],
  },
}

function createWrapper() {
  api.get.mockImplementation((url) => {
    if (url === '/milk-records') return Promise.resolve({ data: [] })
    if (url === '/milk-records/withdrawals') return Promise.resolve({ data: [] })
    if (url === '/animals') return Promise.resolve({ data: [] })
    if (url.includes('feature-flags'))
      return Promise.resolve({
        data: {
          breeding: true,
          milkRecording: true,
          healthIssues: true,
          treatments: true,
          analytics: true,
        },
      })
    return Promise.resolve({ data: [] })
  })

  return mount(MilkRecordingView, { global: { stubs } })
}

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe('MilkRecordingView', () => {
  it('offline: a calm notice instead of the red error banner, reloads when back online', async () => {
    vi.mocked(isOfflineError).mockReturnValue(true)
    connection.value = 'offline'
    const wrapper = createWrapper()
    api.get.mockImplementation((url) =>
      url === '/milk-records'
        ? Promise.reject(new Error('Network Error'))
        : Promise.resolve({ data: [] })
    )
    await flushPromises()

    expect(wrapper.find('.offline-note').exists()).toBe(true)
    expect(wrapper.find('.offline-note').text()).toContain('milkRecording.offlineNotice')
    expect(wrapper.find('.fetch-error-banner').exists()).toBe(false)

    const sessionReads = () => api.get.mock.calls.filter(([url]) => url === '/milk-records').length
    const before = sessionReads()
    api.get.mockImplementation(() => Promise.resolve({ data: [] }))
    connection.value = 'online'
    await flushPromises()
    expect(sessionReads()).toBe(before + 1)
    expect(wrapper.find('.offline-note').exists()).toBe(false)

    vi.mocked(isOfflineError).mockReturnValue(false)
    wrapper.unmount()
  })

  it('reloads the cow list when a sync changed animals, and stops after unmount', async () => {
    const wrapper = createWrapper()
    await flushPromises()
    const herdLoads = () => api.get.mock.calls.filter(([url]) => url === '/animals').length
    const before = herdLoads()

    animalsVersion.value++
    await flushPromises()
    expect(herdLoads()).toBe(before + 1)

    wrapper.unmount()
    animalsVersion.value++
    await flushPromises()
    expect(herdLoads()).toBe(before + 1)
  })

  it('always shows the time picker (even for today)', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.time-row').exists()).toBe(true)
    expect(wrapper.find('.time-input').exists()).toBe(true)
  })

  it('pre-fills time with current time rounded to nearest 15 min', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const timeInput = wrapper.find('.time-input')
    const value = (timeInput.element as any).value
    // Time should match HH:MM pattern
    expect(value).toMatch(/^\d{2}:\d{2}$/)
    // Minutes should be 0, 15, 30, or 45
    const mins = parseInt(value.split(':')[1])
    expect([0, 15, 30, 45]).toContain(mins)
  })

  it('does not render the removed session tab selector', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.findAll('.session-tab').length).toBe(0)
    expect(wrapper.find('.session-tabs').exists()).toBe(false)
  })

  it('renders a derived session badge next to the time input', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const badge = wrapper.find('.derived-session-badge')
    expect(badge.exists()).toBe(true)
    // Badge text starts with an arrow and resolves to one of the session labels.
    // i18n keys fall back to the key path under vue-i18n in test mode, so we
    // just verify the badge is populated with something non-empty.
    expect(badge.text().length).toBeGreaterThan(0)
  })

  it('updates the derived session badge when the time crosses a boundary', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const timeInput = wrapper.find('.time-input')
    await timeInput.setValue('07:00')
    await flushPromises()
    const morningText = wrapper.find('.derived-session-badge').text()

    await timeInput.setValue('10:00')
    await flushPromises()
    const lateMorningText = wrapper.find('.derived-session-badge').text()
    // Its own records are loaded, never the morning's
    expect(api.get).toHaveBeenLastCalledWith(
      '/milk-records',
      expect.objectContaining({ params: expect.objectContaining({ session: 'late_morning' }) })
    )

    await timeInput.setValue('14:00')
    await flushPromises()
    const afternoonText = wrapper.find('.derived-session-badge').text()

    await timeInput.setValue('19:30')
    await flushPromises()
    const eveningText = wrapper.find('.derived-session-badge').text()

    // The four time buckets must produce four distinct badge values.
    expect(new Set([morningText, lateMorningText, afternoonText, eveningText]).size).toBe(4)
  })

  it('renders view history link', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.history-link').exists()).toBe(true)
  })

  it('shows search input', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.search-input').exists()).toBe(true)
  })

  it('lists every animal in milk: calved cows and ewes, incl. pregnant/sick (Phase 20B)', async () => {
    const { useSpeciesStore } = await import('../stores/species')
    useSpeciesStore().all = [
      {
        id: 'sp-sheep',
        code: 'sheep',
        config: {
          life_phases: {
            female: [
              { code: 'lamb', maxMonths: 6 },
              { code: 'ewe', minMonths: 6 },
            ],
            male: [
              { code: 'lamb', maxMonths: 6 },
              { code: 'ram', minMonths: 6 },
            ],
          },
        },
      },
    ]
    const base = { sex: 'female', status: 'active' }
    api.get.mockImplementation((url) => {
      if (url === '/animals')
        return Promise.resolve({
          data: [
            { ...base, id: 'a1', tag_number: '001', life_phase_override: 'cow' },
            { ...base, id: 'a2', tag_number: '002', dob: '2022-01-01' }, // never calved
            { ...base, id: 'a3', tag_number: '003', dob: '2023-01-01', species_id: 'sp-sheep' },
            {
              ...base,
              id: 'a4',
              tag_number: '004',
              life_phase_override: 'cow',
              status: 'pregnant',
            },
            { ...base, id: 'a5', tag_number: '005', life_phase_override: 'cow', status: 'sick' },
            { ...base, id: 'a6', tag_number: '006', life_phase_override: 'cow', status: 'dry' },
            { ...base, id: 'a7', tag_number: '007', life_phase_override: 'cow', status: 'sold' },
          ],
        })
      return Promise.resolve({ data: [] })
    })

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    const tags = wrapper
      .findAllComponents(stubs.MilkEntryCard)
      .map((c) => c.props('cow').tag_number)
    // pregnant and sick cows in milk are listed; dry and sold are not
    expect(tags.sort()).toEqual(['001', '003', '004', '005'])
  })

  it('does not flag cow as on-withdrawal when only meat withdrawal is active', async () => {
    const futureMeat = new Date(Date.now() + 86400000 * 5).toISOString()
    api.get.mockImplementation((url) => {
      if (url === '/animals')
        return Promise.resolve({
          data: [
            {
              id: 'cow-1',
              tag_number: '001',
              name: 'Letty',
              sex: 'female',
              status: 'active',
              life_phase_override: 'cow',
            },
          ],
        })
      if (url === '/milk-records/withdrawals')
        return Promise.resolve({
          data: [
            {
              animal_id: 'cow-1',
              withdrawal_end_milk: null,
              withdrawal_end_meat: futureMeat,
              tag_number: '001',
              animal_name: 'Letty',
              sex: 'female',
              life_phase: 'heifer',
            },
          ],
        })
      if (url === '/milk-records') return Promise.resolve({ data: [] })
      if (url.includes('feature-flags'))
        return Promise.resolve({
          data: {
            breeding: true,
            milkRecording: true,
            healthIssues: true,
            treatments: true,
            analytics: true,
          },
        })
      return Promise.resolve({ data: [] })
    })

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    const card = wrapper.findComponent(stubs.MilkEntryCard)
    expect(card.exists()).toBe(true)
    expect(card.props('onWithdrawal')).toBe(false)
  })

  it('flags cow as on-withdrawal when milk withdrawal is active', async () => {
    const futureMilk = new Date(Date.now() + 86400000 * 5).toISOString()
    api.get.mockImplementation((url) => {
      if (url === '/animals')
        return Promise.resolve({
          data: [
            {
              id: 'cow-2',
              tag_number: '002',
              name: 'Daisy',
              sex: 'female',
              status: 'active',
              life_phase_override: 'cow',
            },
          ],
        })
      if (url === '/milk-records/withdrawals')
        return Promise.resolve({
          data: [
            {
              animal_id: 'cow-2',
              withdrawal_end_milk: futureMilk,
              withdrawal_end_meat: null,
              tag_number: '002',
              animal_name: 'Daisy',
              sex: 'female',
              life_phase: 'cow',
            },
          ],
        })
      if (url === '/milk-records') return Promise.resolve({ data: [] })
      if (url.includes('feature-flags'))
        return Promise.resolve({
          data: {
            breeding: true,
            milkRecording: true,
            healthIssues: true,
            treatments: true,
            analytics: true,
          },
        })
      return Promise.resolve({ data: [] })
    })

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    const card = wrapper.findComponent(stubs.MilkEntryCard)
    expect(card.exists()).toBe(true)
    expect(card.props('onWithdrawal')).toBe(true)
  })

  it('does not flag cow when milk withdrawal is expired', async () => {
    const pastMilk = new Date(Date.now() - 86400000).toISOString()
    api.get.mockImplementation((url) => {
      if (url === '/animals')
        return Promise.resolve({
          data: [
            {
              id: 'cow-3',
              tag_number: '003',
              name: 'Bella',
              sex: 'female',
              status: 'active',
              life_phase_override: 'cow',
            },
          ],
        })
      if (url === '/milk-records/withdrawals')
        return Promise.resolve({
          data: [
            {
              animal_id: 'cow-3',
              withdrawal_end_milk: pastMilk,
              withdrawal_end_meat: null,
              tag_number: '003',
              animal_name: 'Bella',
              sex: 'female',
              life_phase: 'cow',
            },
          ],
        })
      if (url === '/milk-records') return Promise.resolve({ data: [] })
      if (url.includes('feature-flags'))
        return Promise.resolve({
          data: {
            breeding: true,
            milkRecording: true,
            healthIssues: true,
            treatments: true,
            analytics: true,
          },
        })
      return Promise.resolve({ data: [] })
    })

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    const card = wrapper.findComponent(stubs.MilkEntryCard)
    expect(card.exists()).toBe(true)
    expect(card.props('onWithdrawal')).toBe(false)
  })

  it('updates time to session default when switching to a past date', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Change to a past date (typed the farmer's way: dd/mm/yyyy)
    const dateInput = wrapper.find('.session-date .date-input-text')
    await dateInput.setValue('15/01/2026')
    await flushPromises()

    // For a past date, it should default to the session default time
    const timeValue = (wrapper.find('.time-input').element as any).value
    expect(timeValue).toBe('06:00') // morning default
  })

  it('keeps the session date while a new date is only half typed', async () => {
    const wrapper = createWrapper()
    await flushPromises()
    api.get.mockClear()

    const dateInput = wrapper.find('.session-date .date-input-text')
    await dateInput.setValue('15/01/20')
    await flushPromises()

    // No reload against an empty date — entries are saved against it
    const milkCalls = api.get.mock.calls.filter(([url]) => url === '/milk-records')
    expect(milkCalls).toHaveLength(0)

    await dateInput.setValue('15/01/2026')
    await flushPromises()
    const reloaded = api.get.mock.calls.filter(([url]) => url === '/milk-records')
    expect(reloaded.length).toBeGreaterThan(0)
    expect(JSON.stringify(reloaded[0][1])).toContain('2026-01-15')
  })

  it("limits the date to the phone's local today, not the UTC date", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 15, 0, 30)) // 00:30 local
    try {
      const wrapper = createWrapper()
      await flushPromises()
      expect(wrapper.find('.session-date input[type="date"]').attributes('max')).toBe('2026-01-15')
    } finally {
      vi.useRealTimers()
    }
  })

  it('left open with an empty date box: the new day unlocks the cards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 15, 18, 0))
    const wrapper = createWrapper()
    try {
      await flushPromises()
      await wrapper.find('.session-date .date-input-text').setValue('')
      expect((wrapper.vm as any).dateFieldEmpty).toBe(true)
      vi.setSystemTime(new Date(2026, 0, 16, 4, 0))
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
      expect((wrapper.vm as any).dateFieldEmpty).toBe(false)
      expect((wrapper.find('.session-date .date-input-text').element as any).value).toBe(
        '16/01/2026'
      )
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it('a new session while litres were just typed: a notice with a switch button', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 15, 8, 50))
    const wrapper = createWrapper()
    try {
      await flushPromises()
      expect(wrapper.find('.session-notice').exists()).toBe(false)
      vi.setSystemTime(new Date(2026, 0, 15, 9, 5))
      document.dispatchEvent(new Event('pointerdown'))
      await flushPromises()
      expect(wrapper.find('.derived-session-badge').text()).toContain('milkRecording.morning')
      await wrapper.find('.session-notice .btn-primary').trigger('click')
      await flushPromises()
      expect(wrapper.find('.derived-session-badge').text()).toContain('late_morning')
      expect(wrapper.find('.session-notice').exists()).toBe(false)
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it('switching asks first when unsaved values would be lost', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 15, 8, 50))
    const wrapper = createWrapper()
    try {
      await flushPromises()
      const { useMilkRecordsStore } = await import('../stores/milkRecords')
      useMilkRecordsStore().autoSave(
        'cow-1',
        { sampleNumber: 'B7' },
        { session: 'morning', date: '2026-01-15' }
      )
      vi.setSystemTime(new Date(2026, 0, 15, 9, 5))
      document.dispatchEvent(new Event('pointerdown'))
      await flushPromises()
      await wrapper.find('.session-notice .btn-primary').trigger('click')
      const badge = () => wrapper.find('.derived-session-badge').text()
      expect(badge()).toContain('milkRecording.morning')
      // The session question (the milk taken out list has its own delete dialog)
      const dialog = wrapper
        .findAllComponents({ name: 'ConfirmDialog' })
        .find((d: any) => d.props('message') === 'milkRecording.sessionLose')!
      expect(dialog.props('show')).toBe(true)
      dialog.vm.$emit('confirm')
      await flushPromises()
      expect(badge()).toContain('late_morning')
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it('makes the cow cards read-only while the date box is empty', async () => {
    const wrapper = createWrapper()
    await flushPromises()
    const dateInput = wrapper.find('.session-date .date-input-text')
    await dateInput.setValue('')
    await flushPromises()
    const vm = wrapper.vm as any
    expect(vm.dateFieldEmpty).toBe(true)
    await dateInput.setValue('15/01/2026')
    expect(vm.dateFieldEmpty).toBe(false)
  })

  it('unlocks the cards when the same date is typed back', async () => {
    const wrapper = createWrapper()
    await flushPromises()
    const vm = wrapper.vm as any
    const dateInput = wrapper.find('.session-date .date-input-text')
    const original = (dateInput.element as HTMLInputElement).value
    await dateInput.setValue(original.slice(0, -1))
    expect(vm.dateFieldEmpty).toBe(true)
    await dateInput.setValue(original)
    expect(vm.dateFieldEmpty).toBe(false)
  })

  it('warns on both cows that share a sample number (case/space-insensitive), not on a unique one', async () => {
    const cows = ['c1', 'c2', 'c3'].map((id, i) => ({
      id,
      tag_number: `00${i + 1}`,
      sex: 'female',
      status: 'active',
      life_phase_override: 'cow',
    }))
    const records = [
      { id: 'r1', animal_id: 'c1', litres: 10, sample_number: 'a1 ' },
      { id: 'r2', animal_id: 'c2', litres: 11, sample_number: ' A1' },
      { id: 'r3', animal_id: 'c3', litres: 12, sample_number: 'A2' },
    ]
    api.get.mockImplementation((url) => {
      if (url === '/animals') return Promise.resolve({ data: cows })
      if (url === '/milk-records') return Promise.resolve({ data: records })
      if (url.includes('feature-flags')) return Promise.resolve({ data: { milkRecording: true } })
      return Promise.resolve({ data: [] })
    })

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    const flags = Object.fromEntries(
      wrapper
        .findAllComponents(stubs.MilkEntryCard)
        .map((c) => [c.props('cow').id, c.props('duplicateSample')])
    )
    expect(flags).toEqual({ c1: true, c2: true, c3: false })
  })

  it('a cleared litres box removes the record instead of saving 0 L (Phase 20G)', async () => {
    const cow = {
      id: 'c1',
      tag_number: '001',
      sex: 'female',
      status: 'active',
      life_phase_override: 'cow',
    }
    api.get.mockImplementation((url) => {
      if (url === '/animals') return Promise.resolve({ data: [cow] })
      if (url === '/milk-records')
        return Promise.resolve({ data: [{ id: 'r1', animal_id: 'c1', litres: 9 }] })
      if (url.includes('feature-flags')) return Promise.resolve({ data: { milkRecording: true } })
      return Promise.resolve({ data: [] })
    })
    api.delete.mockResolvedValue({ data: {} })
    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()
    const vm = wrapper.vm as any
    const { useMilkRecordsStore } = await import('../stores/milkRecords')
    const store = useMilkRecordsStore()
    const removeSpy = vi.spyOn(store, 'removeRecord')
    const saveSpy = vi.spyOn(store, 'autoSave')
    expect(vm.summary.recorded).toBe(1)

    wrapper.findComponent(stubs.MilkEntryCard).vm.$emit('update', null)
    await flushPromises()

    expect(removeSpy).toHaveBeenCalledWith('c1')
    expect(saveSpy).not.toHaveBeenCalled()
    expect(vm.summary.recorded).toBe(0)
  })

  it('a sample number without litres does not count as recorded', async () => {
    const cow = {
      id: 'c1',
      tag_number: '001',
      sex: 'female',
      status: 'active',
      life_phase_override: 'cow',
    }
    api.get.mockImplementation((url) => {
      if (url === '/animals') return Promise.resolve({ data: [cow] })
      if (url.includes('feature-flags')) return Promise.resolve({ data: { milkRecording: true } })
      return Promise.resolve({ data: [] })
    })
    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()
    const vm = wrapper.vm as any
    const { useMilkRecordsStore } = await import('../stores/milkRecords')
    const store = useMilkRecordsStore()

    store.records['c1'] = { id: 'd1', animal_id: 'c1', sample_number: 'Z9' }
    expect(vm.summary.recorded).toBe(0)
    store.records['c1'] = { id: 'd1', animal_id: 'c1', sample_number: 'Z9', litres: 7 }
    expect(vm.summary.recorded).toBe(1)
  })
})

describe('MilkRecordingView — a search with no cow in milk says why', () => {
  const herd = [
    {
      id: 'm1',
      tag_number: '1513',
      name: 'Bella',
      sex: 'female',
      status: 'active',
      life_phase_override: 'cow',
    },
    {
      id: 'd1',
      tag_number: '1514',
      name: null,
      sex: 'female',
      status: 'dead',
      life_phase_override: 'cow',
    },
    {
      id: 'h1',
      tag_number: '2001',
      name: 'Kalfie',
      sex: 'female',
      status: 'active',
      life_phase_override: 'heifer',
    },
    { id: 'b1', tag_number: '3001', name: null, sex: 'male', status: 'active' },
  ]
  const linkStubs = {
    ...stubs,
    SearchInput: { template: '<input class="search-input" />', props: ['modelValue'] },
    RouterLink: { template: '<a class="rl" :data-to="to"><slot /></a>', props: ['to'] },
  }

  async function mountWithSearch(term: string) {
    api.get.mockImplementation((url) => Promise.resolve({ data: url === '/animals' ? herd : [] }))
    const wrapper = mount(MilkRecordingView, { global: { stubs: linkStubs } })
    await flushPromises()
    wrapper.findComponent(linkStubs.SearchInput as any).vm.$emit('update:modelValue', term)
    await flushPromises()
    return wrapper
  }

  it("searching a dead cow's tag lists her as Dead with a link to her page", async () => {
    const wrapper = await mountWithSearch('1514')
    expect(wrapper.findAllComponents(stubs.MilkEntryCard)).toHaveLength(0)
    expect(wrapper.text()).toContain('milkRecording.notInMilkMatches')
    const links = wrapper.findAll('.not-in-milk-list a')
    expect(links).toHaveLength(1)
    expect(links[0].attributes('data-to')).toBe('/animals/d1')
    expect(links[0].text()).toContain('1514')
    expect(links[0].text()).toContain('milkRecording.notInMilkReason.dead')
  })

  it('names the reason for a heifer and a male', async () => {
    const heifer = await mountWithSearch('kalfie')
    expect(heifer.text()).toContain('milkRecording.notInMilkReason.notCalved')
    const bull = await mountWithSearch('3001')
    expect(bull.text()).toContain('milkRecording.notInMilkReason.male')
  })

  it('a search matching nothing keeps the old empty text', async () => {
    const wrapper = await mountWithSearch('9999')
    expect(wrapper.find('.not-in-milk-list').exists()).toBe(false)
    expect(wrapper.text()).toContain('milkRecording.noActiveCows')
  })

  it('a search matching a cow in milk lists her, no hint', async () => {
    const wrapper = await mountWithSearch('151')
    const tags = wrapper
      .findAllComponents(stubs.MilkEntryCard)
      .map((c) => c.props('cow').tag_number)
    expect(tags).toEqual(['1513'])
    expect(wrapper.find('.not-in-milk-list').exists()).toBe(false)
  })
})

describe('MilkRecordingView — never lists a partial herd', () => {
  it('shows loading over a herd-list page, then finds a cow from the cached herd', async () => {
    const { useAnimalsStore } = await import('../stores/animals')
    const animalsStore = useAnimalsStore()
    // A herd-list page left in the store (20 per page): cow 1513 isn't on it
    animalsStore.animals = [
      { id: 'p1', tag_number: '0001', sex: 'female', status: 'active', life_phase_override: 'cow' },
    ]
    animalsStore.fullHerd = false
    let releaseCache = () => {}
    const cacheGate = new Promise<void>((r) => (releaseCache = r))
    // Dexie's PromiseExtended type: a plain promise is enough for the store
    vi.mocked(db.animals.toArray).mockImplementationOnce((() =>
      cacheGate.then(() => [
        {
          id: 'p1',
          tag_number: '0001',
          sex: 'female',
          status: 'active',
          life_phase_override: 'cow',
        },
        {
          id: 'c9',
          tag_number: '1513',
          sex: 'female',
          status: 'active',
          life_phase_override: 'cow',
        },
      ])) as any)
    let releaseHerd = () => {}
    const herdGate = new Promise<void>((r) => (releaseHerd = r))
    api.get.mockImplementation((url) =>
      url === '/animals' ? herdGate.then(() => ({ data: [] })) : Promise.resolve({ data: [] })
    )
    const searchStub = { template: '<input class="search-input" />', props: ['modelValue'] }

    const wrapper = mount(MilkRecordingView, {
      global: { stubs: { ...stubs, SearchInput: searchStub } },
    })
    // Before the cached herd is read: loading, not the leftover page
    await flushPromises()
    expect(wrapper.findAllComponents(stubs.MilkEntryCard)).toHaveLength(0)
    expect(wrapper.find('.spinner').exists()).toBe(true)

    releaseCache()
    await flushPromises()
    wrapper.findComponent(searchStub as any).vm.$emit('update:modelValue', '1513')
    await flushPromises()
    const tags = wrapper
      .findAllComponents(stubs.MilkEntryCard)
      .map((c) => c.props('cow').tag_number)
    expect(tags).toEqual(['1513'])
    // The session's records and withdrawals loaded without waiting for the herd
    const urls = api.get.mock.calls.map(([url]) => url)
    expect(urls).toContain('/milk-records')
    expect(urls).toContain('/milk-records/withdrawals')

    releaseHerd()
    await flushPromises()
    wrapper.unmount()
  })
})

describe('MilkRecordingView — a phone that never finished downloading the herd', () => {
  it('offline: says some animals may be missing', async () => {
    const anyDb = db as any
    anyDb.syncMeta = { get: vi.fn().mockResolvedValue(undefined) } // no finished download
    vi.mocked(isOfflineError).mockReturnValue(true)
    vi.mocked(db.animals.toArray).mockResolvedValue([
      { id: 'c1', tag_number: '0001', sex: 'female', status: 'active', life_phase_override: 'cow' },
    ])
    api.get.mockImplementation(() => Promise.reject(new Error('Network Error')))

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.text()).toContain('animals.herdIncomplete')
    expect(wrapper.findAllComponents(stubs.MilkEntryCard)).toHaveLength(1)

    vi.mocked(isOfflineError).mockReturnValue(false)
    vi.mocked(db.animals.toArray).mockResolvedValue([])
    delete anyDb.syncMeta
    wrapper.unmount()
  })
})

describe('MilkRecordingView — a cow on withdrawal never looks clean (phone first)', () => {
  const cow = {
    id: 'cow-2',
    tag_number: '002',
    sex: 'female',
    status: 'active',
    life_phase_override: 'cow',
  }
  const future = new Date(Date.now() + 86400000 * 5).toISOString()
  const card = (wrapper: any) => wrapper.findComponent(stubs.MilkEntryCard)

  function hangServer() {
    api.get.mockImplementation(() => new Promise(() => {})) // every /api request hangs
  }

  beforeEach(() => {
    connection.value = 'online'
    vi.mocked(isOfflineError).mockReturnValue(false)
    // An earlier test swapped in a phone that never finished a pull: this one has finished
    ;(db as any).syncMeta = {
      get: vi.fn().mockResolvedValue({ value: '2026-12-17T10:00:00Z' }),
      put: vi.fn(),
    }
    // Drop gated one-time answers an earlier test may have left queued
    vi.mocked(db.animals.toArray).mockReset()
    vi.mocked(db.animals.toArray).mockResolvedValue([cow])
    mockPhoneTreatments.length = 0
  })

  it("lists the cow from the phone and flags her from the phone's treatments while the server hangs", async () => {
    mockPhoneTreatments.push({ id: 't1', animal_id: 'cow-2', withdrawal_end_milk: future })
    hangServer()

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    expect(card(wrapper).exists()).toBe(true)
    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it("keeps the cards hidden until the phone's withdrawals are read", async () => {
    mockPhoneTreatments.push({ id: 't1', animal_id: 'cow-2', withdrawal_end_milk: future })
    let release = () => {}
    const gate = new Promise<void>((r) => (release = r))
    vi.mocked(db.treatments.filter).mockImplementationOnce(((fn: (t: any) => boolean) => ({
      toArray: async () => {
        await gate
        return mockPhoneTreatments.filter(fn)
      },
    })) as any)
    hangServer()

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()
    expect(card(wrapper).exists()).toBe(false)
    expect(wrapper.find('.spinner').exists()).toBe(true)

    release()
    await flushPromises()
    expect(card(wrapper).exists()).toBe(true)
    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it('an expired withdrawal on the phone does not flag her', async () => {
    mockPhoneTreatments.push({
      id: 't1',
      animal_id: 'cow-2',
      withdrawal_end_milk: new Date(Date.now() - 86400000).toISOString(),
    })
    hangServer()

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    expect(card(wrapper).props('onWithdrawal')).toBe(false)
  })

  it("uses the server's list once it has answered (a withdrawal lifted elsewhere clears)", async () => {
    mockPhoneTreatments.push({ id: 't1', animal_id: 'cow-2', withdrawal_end_milk: future })
    api.get.mockImplementation((url) =>
      url === '/milk-records/withdrawals' ? Promise.resolve({ data: [] }) : new Promise(() => {})
    )

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    expect(card(wrapper).props('onWithdrawal')).toBe(false)
  })

  it('shows the loading state, not "no cows", while the herd is not on the phone yet', async () => {
    vi.mocked(db.animals.toArray).mockResolvedValue([])
    hangServer()

    const wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.spinner').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('milkRecording.noActiveCows')
  })
})
