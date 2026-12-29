import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockRouter = { push: vi.fn() }
const mockRoute: { query: Record<string, string> } = { query: {} }
vi.mock('vue-router', () => ({ useRouter: () => mockRouter, useRoute: () => mockRoute }))

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

vi.mock('../services/syncManager', () => {
  const { ref: r } = require('vue')
  return {
    isOnline: r(true),
    pendingCount: r(0),
    isSyncing: r(false),
    lastSyncTime: r(null),
    failedItems: r([]),
    conflicts: r([]),
    waitingItems: r([]),
    MAX_ATTEMPTS: 5,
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
  }
})

vi.mock('../db/indexedDB', () => ({
  default: {
    breedingEvents: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
      toArray: vi.fn().mockResolvedValue([]),
      orderBy: vi.fn().mockReturnValue({
        reverse: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    cows: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
      orderBy: vi.fn().mockReturnValue({
        reverse: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    syncQueue: {
      where: vi.fn().mockReturnValue({
        aboveOrEqual: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
      bulkDelete: vi.fn(),
    },
  },
}))

import BreedingNotificationsView from '../views/BreedingNotificationsView.vue'
import { useBreedingEventsStore } from '../stores/breedingEvents'
import { createPinia, setActivePinia } from 'pinia'

// ── Helpers ──────────────────────────────────────────────────────────────────

const ConfirmDialogStub = {
  name: 'ConfirmDialog',
  template: '<div class="confirm-dialog" :data-show="show" />',
  props: ['show', 'message', 'confirmLabel', 'cancelLabel', 'loading'],
}

const stubs = {
  AppHeader: { template: '<div class="app-header"><slot /></div>' },
  ConfirmDialog: ConfirmDialogStub,
  SyncIndicator: true,
  SyncPanel: true,
}

function createWrapper() {
  return mount(BreedingNotificationsView, {
    global: { stubs },
  })
}

function seedUpcoming(store, data = {}) {
  store.upcoming.needsAttention = (data as any).needsAttention || []
  store.upcoming.heats = (data as any).heats || []
  store.upcoming.calvings = (data as any).calvings || []
  store.upcoming.pregChecks = (data as any).pregChecks || []
  store.upcoming.dryOffs = (data as any).dryOffs || []
  store.upcoming.heifersReady = (data as any).heifersReady || []
  store.loading = false
}

const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
const in3Days = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10)

// ── Tests ────────────────────────────────────────────────────────────────────

describe('BreedingNotificationsView', () => {
  let store

  beforeEach(() => {
    vi.clearAllMocks()
    mockRoute.query = {}
    setActivePinia(createPinia())
    store = useBreedingEventsStore()
    // Prevent actual API call on mount
    vi.spyOn(store, 'fetchUpcoming').mockResolvedValue(undefined)
  })

  it('renders filter chips with correct counts', async () => {
    seedUpcoming(store, {
      heats: [{ id: 'h1', animal_id: 'c1', tag_number: 'C001', expected_next_heat: tomorrow }],
      calvings: [{ id: 'ca1', animal_id: 'c2', tag_number: 'C002', expected_calving: in3Days }],
      needsAttention: [{ id: 'n1', animal_id: 'c3', tag_number: 'C003', alert_type: 'heat' }],
    })
    const wrapper = createWrapper()
    await flushPromises()

    const chips = wrapper.findAll('.chip')
    expect(chips.length).toBe(11) // 6 category + 5 time filter chips

    // All chip count = needsAttention(1) + heats(1) + calvings(1)
    expect(chips[0].text()).toContain('3')
    // Heats chip = 1 upcoming + 1 overdue heat
    expect(chips[1].text()).toContain('2')
    // Calvings chip = 1
    expect(chips[2].text()).toContain('1')
  })

  it('shows grouped layout in "All" filter', async () => {
    seedUpcoming(store, {
      needsAttention: [{ id: 'n1', animal_id: 'c1', tag_number: 'C001', alert_type: 'heat' }],
      heats: [{ id: 'h1', animal_id: 'c2', tag_number: 'C002', expected_next_heat: tomorrow }],
    })
    const wrapper = createWrapper()
    await flushPromises()

    // Should show attention section and heats group
    expect(wrapper.find('.attention-section').exists()).toBe(true)
    expect(wrapper.find('.alert-group').exists()).toBe(true)
  })

  it('shows flat list in category filter', async () => {
    seedUpcoming(store, {
      needsAttention: [{ id: 'n1', animal_id: 'c1', tag_number: 'C001', alert_type: 'heat' }],
      heats: [{ id: 'h1', animal_id: 'c2', tag_number: 'C002', expected_next_heat: tomorrow }],
    })
    const wrapper = createWrapper()
    await flushPromises()

    // Click heats chip
    const chips = wrapper.findAll('.chip')
    await chips[1].trigger('click')

    // Flat list: no attention section, no group headers
    expect(wrapper.find('.attention-section').exists()).toBe(false)
    expect(wrapper.find('.alert-group').exists()).toBe(false)
    // Should have items
    expect(wrapper.findAll('.alert-row').length).toBeGreaterThan(0)
  })

  it('shows overdue items first in category filter', async () => {
    seedUpcoming(store, {
      needsAttention: [{ id: 'n1', animal_id: 'c1', tag_number: 'C-OVERDUE', alert_type: 'heat' }],
      heats: [
        { id: 'h1', animal_id: 'c2', tag_number: 'C-UPCOMING', expected_next_heat: tomorrow },
      ],
    })
    const wrapper = createWrapper()
    await flushPromises()

    // Click heats chip
    await wrapper.findAll('.chip')[1].trigger('click')

    const badges = wrapper.findAll('.alert-badge')
    expect(badges[0].classes()).toContain('overdue')
  })

  it('shows empty state when no notifications', async () => {
    seedUpcoming(store, {})
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.empty-state').exists()).toBe(true)
  })

  it('clicking alert row navigates to cow repro', async () => {
    seedUpcoming(store, {
      heats: [{ id: 'h1', animal_id: 'cow-abc', tag_number: 'C001', expected_next_heat: tomorrow }],
    })
    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('.alert-row').trigger('click')
    expect(mockRouter.push).toHaveBeenCalledWith('/animals/cow-abc/repro')
  })

  it('dismiss button opens confirm dialog', async () => {
    seedUpcoming(store, {
      needsAttention: [{ id: 'n1', animal_id: 'c1', tag_number: 'C001', alert_type: 'heat' }],
    })
    const wrapper = createWrapper()
    await flushPromises()

    // Dialog initially hidden
    expect(wrapper.find('.confirm-dialog').attributes('data-show')).toBe('false')

    // Click the per-row dismiss button (second .btn-sm-dismiss; first is "Dismiss All")
    await wrapper.findAll('.btn-sm-dismiss')[1].trigger('click')

    // After clicking dismiss, the show prop should be truthy
    expect(wrapper.find('.confirm-dialog').attributes('data-show')).toBe('true')
  })

  it('alerts the phone never got: says so instead of "no notifications"', async () => {
    store.upcomingNotOnPhone = true
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.empty-state').text()).toContain('notOnPhoneYet')
  })

  it('dry-off cards show accept/reject actions', async () => {
    seedUpcoming(store, {
      dryOffs: [{ id: 'd1', animal_id: 'c1', tag_number: 'C001', expected_dry_off: tomorrow }],
    })
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.dryoff-actions').exists()).toBe(true)
    expect(wrapper.findAll('.btn-sm-action').length).toBe(2)
  })

  it('show more toggle works for heats', async () => {
    const manyHeats = Array.from({ length: 8 }, (_, i) => ({
      id: `h${i}`,
      animal_id: `c${i}`,
      tag_number: `C${i}`,
      expected_next_heat: tomorrow,
    }))
    seedUpcoming(store, { heats: manyHeats })
    const wrapper = createWrapper()
    await flushPromises()

    // Initially 5 visible
    expect(wrapper.findAll('.alert-row').length).toBe(5)

    // Click show more
    await wrapper.find('.show-more-btn').trigger('click')
    expect(wrapper.findAll('.alert-row').length).toBe(8)
  })

  describe('Phase 20D: push alert links, muted animals, heifers', () => {
    const heat = (id, tag, extra = {}) => ({
      id,
      animal_id: `c-${id}`,
      tag_number: tag,
      expected_next_heat: tomorrow,
      ...extra,
    })

    it('?type=heat opens on the heats list', async () => {
      mockRoute.query = { type: 'heat' }
      seedUpcoming(store, {
        heats: [heat('h1', 'H001')],
        calvings: [{ id: 'ca1', animal_id: 'c2', tag_number: 'C002', expected_calving: in3Days }],
      })
      const wrapper = createWrapper()
      await flushPromises()
      expect(wrapper.findAll('.chip')[1].classes()).toContain('active')
      expect(wrapper.text()).toContain('H001')
      expect(wrapper.text()).not.toContain('C002')
    })

    it('an unknown ?type= falls back to All', async () => {
      mockRoute.query = { type: 'nonsense' }
      seedUpcoming(store, { heats: [heat('h1', 'H001')] })
      const wrapper = createWrapper()
      await flushPromises()
      expect(wrapper.findAll('.chip')[0].classes()).toContain('active')
    })

    it('shows the muted icon only on muted rows (the animal stays listed)', async () => {
      seedUpcoming(store, { heats: [heat('h1', 'H001', { muted: true }), heat('h2', 'H002')] })
      const wrapper = createWrapper()
      await flushPromises()
      const rows = wrapper.findAll('.alert-row')
      expect(rows).toHaveLength(2)
      expect(rows[0].find('.muted-icon').exists()).toBe(true)
      expect(rows[1].find('.muted-icon').exists()).toBe(false)
    })

    it('lists late heifers with a filter chip, and ?type=heifer_ready opens it', async () => {
      mockRoute.query = { type: 'heifer_ready' }
      seedUpcoming(store, {
        heifersReady: [
          {
            id: 'f1',
            animal_id: 'f1',
            tag_number: 'F001',
            late_since: '2026-01-01',
            age_months: 19,
            alert_type: 'heifer_ready',
          },
        ],
      })
      const wrapper = createWrapper()
      await flushPromises()
      expect(wrapper.findAll('.chip')[5].classes()).toContain('active')
      expect(wrapper.findAll('.chip')[5].text()).toContain('1')
      expect(wrapper.text()).toContain('F001')
      expect(wrapper.text()).toContain('breeding.alert.heiferLate')
    })
  })

  // ── Phase 25: dismiss one alert ─────────────────────────────────────────────

  async function confirmDismiss(wrapper) {
    wrapper.findComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm')
    await flushPromises()
  }

  it('a coming-up heat has Dismiss; confirming hides only the heat', async () => {
    seedUpcoming(store, {
      heats: [{ id: 'e1', animal_id: 'c1', tag_number: 'C001', expected_next_heat: tomorrow }],
      pregChecks: [{ id: 'e1', animal_id: 'c1', tag_number: 'C001', expected_preg_check: in3Days }],
    })
    store.dismissEvent = vi.fn().mockResolvedValue({})
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.findAll('.btn-sm-dismiss')).toHaveLength(2)
    await wrapper.findAll('.btn-sm-dismiss')[0].trigger('click')
    expect(mockRouter.push).not.toHaveBeenCalled()
    expect(wrapper.findComponent({ name: 'ConfirmDialog' }).props('message')).toContain(
      'dismissAlertConfirm'
    )
    await confirmDismiss(wrapper)
    expect(store.dismissEvent).toHaveBeenCalledWith('e1', 'heat')
  })

  it('heifers ready rows have no Dismiss', async () => {
    seedUpcoming(store, {
      heifersReady: [{ id: 'f1', animal_id: 'f1', tag_number: 'F001', ready_date: tomorrow }],
    })
    const wrapper = createWrapper()
    await flushPromises()
    expect(wrapper.findAll('.btn-sm-dismiss')).toHaveLength(0)
  })

  it('dry-off "Not yet" hides only the dry-off', async () => {
    seedUpcoming(store, {
      dryOffs: [{ id: 'd1', animal_id: 'c3', tag_number: 'C003', expected_dry_off: tomorrow }],
    })
    store.dismissEvent = vi.fn().mockResolvedValue({})
    const wrapper = createWrapper()
    await flushPromises()
    await wrapper.findAll('.dryoff-actions .btn-sm-action')[1].trigger('click')
    await confirmDismiss(wrapper)
    expect(store.dismissEvent).toHaveBeenCalledWith('d1', 'dry_off')
  })

  it('Dismiss all sends each row with its own alert type', async () => {
    seedUpcoming(store, {
      needsAttention: [
        { id: 'n1', animal_id: 'c1', tag_number: 'C001', alert_type: 'heat' },
        { id: 'n2', animal_id: 'c2', tag_number: 'C002', alert_type: 'preg_check' },
      ],
    })
    store.dismissBatch = vi.fn().mockResolvedValue(undefined)
    const wrapper = createWrapper()
    await flushPromises()
    await wrapper.find('.attention-header .btn-sm-dismiss').trigger('click')
    wrapper.findAllComponents({ name: 'ConfirmDialog' })[1].vm.$emit('confirm')
    await flushPromises()
    expect(store.dismissBatch).toHaveBeenCalledWith([
      { id: 'n1', alert_type: 'heat' },
      { id: 'n2', alert_type: 'preg_check' },
    ])
  })

  it('labels heat day 1 and day 2, and how late a calving is', async () => {
    seedUpcoming(store, {
      heats: [
        {
          id: 'h2',
          animal_id: 'c2',
          tag_number: 'C002',
          expected_next_heat: tomorrow,
          heat_day: 2,
        },
        {
          id: 'h1',
          animal_id: 'c1',
          tag_number: 'C001',
          expected_next_heat: tomorrow,
          heat_day: 1,
        },
      ],
      needsAttention: [
        { id: 'n3', animal_id: 'c3', tag_number: 'C003', alert_type: 'calving', days_late: 45 },
      ],
    })
    const wrapper = createWrapper()
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain('breeding.alert.heatDay2')
    expect(text).toContain('breeding.alert.heatToday')
    expect(text).toContain('breeding.alert.calvingDaysLate')
  })

  it('a heat on day 2 counts under "This week" (review fix)', async () => {
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
    seedUpcoming(store, {
      heats: [
        {
          id: 'h2',
          animal_id: 'c2',
          tag_number: 'C002',
          expected_next_heat: yesterday,
          heat_day: 2,
        },
      ],
    })
    const wrapper = createWrapper()
    await flushPromises()
    const week = wrapper
      .findAll('.chip-time')
      .find((c) => c.text().includes('breeding.filterThisWeek'))
    await week!.trigger('click')
    expect(wrapper.text()).toContain('C002')
  })
})
