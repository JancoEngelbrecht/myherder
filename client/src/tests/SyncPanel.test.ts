import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import SyncPanel from '../components/molecules/SyncPanel.vue'

vi.mock('../services/syncManager', () => {
  const { ref, computed } = require('vue')
  const connection = ref('online')
  return {
    connection,
    isOnline: computed(() => connection.value === 'online'),
    pendingCount: ref(0),
    isSyncing: ref(false),
    lastSyncTime: ref(null),
    failedItems: ref([]),
    conflicts: ref([]),
    waitingItems: ref([]),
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
    syncQueue: {
      where: vi.fn().mockReturnValue({
        aboveOrEqual: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
      bulkDelete: vi.fn(),
      update: vi.fn(),
    },
  },
}))

describe('SyncPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders panel content when show prop is true', async () => {
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    expect(wrapper.find('.sync-panel').exists()).toBe(true)
  })

  it('weak signal: explains that saved data is shown and changes stay on the phone', async () => {
    const syncManager = await import('../services/syncManager')
    syncManager.connection.value = 'weak'
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    expect(wrapper.find('.status-label').text()).toBe('sync.weakSignal')
    expect(wrapper.find('.status-dot').classes()).toContain('weak')
    expect(wrapper.find('.weak-hint').text()).toBe('sync.weakSignalHint')
    // Sync now stays available: it always tries
    expect(wrapper.find('.btn-primary').attributes('disabled')).toBeUndefined()
    syncManager.connection.value = 'online'
  })

  it('no weak hint while online', async () => {
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()
    expect(wrapper.find('.weak-hint').exists()).toBe(false)
  })

  it('does not render panel content when show prop is false', () => {
    const wrapper = mount(SyncPanel, {
      props: { show: false },
      global: { stubs: { teleport: true } },
    })

    expect(wrapper.find('.sync-panel').exists()).toBe(false)
  })

  it('displays pending sync count in status label', async () => {
    // Modify the syncManager mock's pendingCount for this test
    const syncManager = await import('../services/syncManager')
    syncManager.pendingCount.value = 3

    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    // Status label shows pending count when there are pending items
    const statusLabel = wrapper.find('.status-label')
    expect(statusLabel.exists()).toBe(true)

    // Reset for other tests
    syncManager.pendingCount.value = 0
  })

  it('shows last sync timestamp when lastSyncTime is set', async () => {
    const syncManager = await import('../services/syncManager')
    syncManager.lastSyncTime.value = '2026-03-04T10:00:00.000Z'

    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    const infoRows = wrapper.findAll('.info-row')
    expect(infoRows.length).toBeGreaterThan(0)
    // The .info-value should show the formatted time
    const infoValue = wrapper.find('.info-value.mono')
    expect(infoValue.exists()).toBe(true)
    expect(infoValue.text()).toBeTruthy()

    // Reset
    syncManager.lastSyncTime.value = null
  })

  it('renders a sync now button in panel actions', async () => {
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    const syncBtn = wrapper.find('.panel-actions .btn-primary')
    expect(syncBtn.exists()).toBe(true)
  })

  // Phase 23: a failed entry names the cow, shows what was entered and what to do
  it('a failed entry shows the cow tag, the entered values and the not-found hint', async () => {
    const syncManager = await import('../services/syncManager')
    syncManager.failedItems.value = [
      {
        autoId: 1,
        entityType: 'milkRecords',
        label: '1627',
        data: { id: 'm-1', animal_id: 'cow-a', litres: 7, session: 'afternoon' },
        lastError: 'Animal not found',
        lastCode: 'NOT_FOUND',
      },
    ]
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    const row = wrapper.find('.failed-row')
    expect(row.text()).toContain('1627')
    expect(row.text()).toContain('7 · afternoon')
    expect(row.text()).toContain('sync.failedNotFoundHint')
    expect(row.text()).not.toContain('Animal not found')
    syncManager.failedItems.value = []
  })

  // Phase 24: a new animal refused because another animal holds its tag
  it('a refused duplicate tag shows the tag and the tag-taken hint, not the raw error', async () => {
    const syncManager = await import('../services/syncManager')
    syncManager.failedItems.value = [
      {
        autoId: 4,
        entityType: 'animals',
        action: 'create',
        label: '1514',
        data: { id: 'local-1', tag_number: '1514', sex: 'female', is_external: false },
        lastError: 'Tag number already in use',
        lastCode: 'TAG_TAKEN',
      },
    ]
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    const row = wrapper.find('.failed-row')
    expect(row.text()).toContain('1514')
    expect(row.text()).toContain('sync.failedTagTakenHint')
    expect(row.text()).not.toContain('sync.failedNotFoundHint')
    expect(row.text()).not.toContain('Tag number already in use')
    expect(row.text()).toContain('1514 · female')
    expect(row.text()).not.toContain('false')
    syncManager.failedItems.value = []
  })

  it('another 404 (e.g. a milk record deleted elsewhere) shows its own error, not the cow hint', async () => {
    const syncManager = await import('../services/syncManager')
    syncManager.failedItems.value = [
      {
        autoId: 3,
        entityType: 'milkRecords',
        label: '2036',
        data: { litres: 10 },
        lastError: 'Milk record not found',
        lastCode: 'NOT_FOUND',
      },
    ]
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    const row = wrapper.find('.failed-row')
    expect(row.text()).toContain('Milk record not found')
    expect(row.text()).not.toContain('sync.failedNotFoundHint')
    syncManager.failedItems.value = []
  })

  it('a failed entry without label or code shows the server error as before', async () => {
    const syncManager = await import('../services/syncManager')
    syncManager.failedItems.value = [
      { autoId: 2, entityType: 'animals', data: {}, lastError: 'Admin access required' },
    ]
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()

    const row = wrapper.find('.failed-row')
    expect(row.text()).toContain('Admin access required')
    expect(row.find('.failed-label').exists()).toBe(false)
    syncManager.failedItems.value = []
  })

  // Phase 23: one stuck entry reads as "1 failed", not "Pending (1)" plus a failed list
  describe('failed entries are not also counted as pending', () => {
    const failedEntry = { autoId: 1, entityType: 'milkRecords', attempts: 5, lastError: 'x' }
    const okEntry = (autoId: number) => ({ autoId, entityType: 'milkRecords', attempts: 0 })

    async function mountWith(pending: number, entries: any[]) {
      const syncManager = await import('../services/syncManager')
      syncManager.pendingCount.value = pending
      syncManager.failedItems.value = entries.filter((e) => e.attempts >= 5)
      vi.mocked(syncManager.getPending).mockResolvedValue(entries)
      const wrapper = mount(SyncPanel, {
        props: { show: true },
        global: { stubs: { teleport: true } },
      })
      await flushPromises()
      return { wrapper, syncManager }
    }

    it('only failed entries: status says failed, no pending section', async () => {
      const { wrapper, syncManager } = await mountWith(1, [failedEntry])

      expect(wrapper.find('.status-label').text()).toBe('sync.failedCount')
      expect(wrapper.text()).not.toContain('sync.pendingItems')
      syncManager.pendingCount.value = 0
      syncManager.failedItems.value = []
    })

    it('failed and pending: pending counts only the entries still waiting', async () => {
      const { wrapper, syncManager } = await mountWith(3, [failedEntry, okEntry(2), okEntry(3)])

      expect(wrapper.find('.status-label').text()).toBe('sync.pendingCount')
      expect(wrapper.find('.pending-count').text()).toBe('2')
      expect(wrapper.findAll('.failed-row')).toHaveLength(1)
      syncManager.pendingCount.value = 0
      syncManager.failedItems.value = []
    })
  })
})

describe('SyncPanel — ready to work without signal', () => {
  /** Opens the panel for a farm worker; the open runs one check (jsdom: no service worker). */
  async function open() {
    const { useAuthStore } = await import('../stores/auth')
    useAuthStore().user = { id: 'u1', farm_id: 'f1', role: 'worker', permissions: [] }
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()
    return wrapper
  }
  async function setParts(parts: Record<string, unknown>) {
    const { offlineParts, offlineReady } = await import('../composables/useOfflineReady')
    offlineParts.value = { app: 'saved', farm: true, reason: null, ...parts } as never
    offlineReady.value = offlineParts.value.app === 'saved' && offlineParts.value.farm
    await flushPromises()
  }
  const part = (wrapper, name: 'app' | 'farm') => wrapper.find(`[data-test="offline-part-${name}"]`)

  it('a browser without a service worker (jsdom) says it cannot save the app', async () => {
    const wrapper = await open()
    expect(part(wrapper, 'app').text()).toContain('sync.offlinePartApp.unsupported')
  })

  it('names each missing app part on its own line, and the farm line only when the data is missing', async () => {
    const wrapper = await open()
    for (const app of ['missing', 'saving', 'failed', 'unsupported']) {
      await setParts({ app, farm: true })
      expect(part(wrapper, 'app').text()).toContain(`sync.offlinePartApp.${app}`)
      expect(part(wrapper, 'farm').exists()).toBe(false)
      expect(wrapper.find('[data-test="offline-ready"]').text()).not.toContain(
        'sync.offlineReadyYes'
      )
    }
    await setParts({ app: 'saved', farm: false })
    expect(part(wrapper, 'app').exists()).toBe(false)
    expect(part(wrapper, 'farm').text()).toContain('sync.offlinePartFarm')
  })

  it('both parts missing: both lines', async () => {
    const wrapper = await open()
    await setParts({ app: 'missing', farm: false })
    expect(part(wrapper, 'app').exists()).toBe(true)
    expect(part(wrapper, 'farm').exists()).toBe(true)
  })

  it('a failed save shows why, in small type after the line', async () => {
    const wrapper = await open()
    await setParts({ app: 'failed', reason: 'SecurityError' })
    expect(part(wrapper, 'app').find('.part-reason').text()).toBe('(SecurityError)')
    await setParts({ app: 'missing', reason: null })
    expect(part(wrapper, 'app').find('.part-reason').exists()).toBe(false)
  })

  it('ready: one Ready, no part lines', async () => {
    const wrapper = await open()
    await setParts({ app: 'saved', farm: true })
    const row = wrapper.find('[data-test="offline-ready"]')
    expect(row.text()).toContain('sync.offlineReadyYes')
    expect(row.find('.is-ready').exists()).toBe(true)
    expect(part(wrapper, 'app').exists()).toBe(false)
    expect(part(wrapper, 'farm').exists()).toBe(false)
  })

  it('shows the address in use and the app version', async () => {
    const wrapper = await open()
    expect(wrapper.find('[data-test="address"]').text()).toContain('sync.addressLabel')
    expect(wrapper.find('[data-test="address"]').text()).toContain(window.location.host)
    expect(wrapper.find('[data-test="app-version"]').text()).toContain('profile.appVersion')
  })

  it('says the farm’s data is still downloading while a sync runs on a device that is not ready', async () => {
    const { isSyncing, lastSyncTime } = await import('../services/syncManager')
    isSyncing.value = false
    lastSyncTime.value = null
    const wrapper = await open()
    await setParts({ app: 'saving', farm: false })
    expect(wrapper.find('[data-test="downloading"]').exists()).toBe(false)

    isSyncing.value = true
    await flushPromises()
    expect(wrapper.find('[data-test="downloading"]').text()).toContain('sync.downloadingFarm')
    // still the not-ready lines above it
    expect(part(wrapper, 'farm').exists()).toBe(true)

    isSyncing.value = false
    await flushPromises()
    expect(wrapper.find('[data-test="downloading"]').exists()).toBe(false)

    // a ready device syncing is not downloading the farm
    await setParts({ app: 'saved', farm: true })
    isSyncing.value = true
    await flushPromises()
    expect(wrapper.find('[data-test="downloading"]').exists()).toBe(false)

    // data already downloaded but the app not saved yet: a normal sync, not a download
    await setParts({ app: 'missing', farm: true })
    lastSyncTime.value = '2026-12-20T06:00:00.000Z'
    await flushPromises()
    expect(wrapper.find('[data-test="downloading"]').exists()).toBe(false)
    isSyncing.value = false
    lastSyncTime.value = null
  })

  it('has no such line for a super admin without a farm', async () => {
    const { useAuthStore } = await import('../stores/auth')
    useAuthStore().user = { id: 's1', farm_id: null, role: 'super_admin' }
    const wrapper = mount(SyncPanel, {
      props: { show: true },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()
    expect(wrapper.find('[data-test="offline-ready"]').exists()).toBe(false)
  })
})
