import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import SyncIndicator from '../components/atoms/SyncIndicator.vue'

// Mock syncManager so sync store can initialize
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
  }
})

vi.mock('../db/indexedDB', () => ({
  default: {
    syncQueue: {
      where: vi.fn().mockReturnValue({
        aboveOrEqual: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
      bulkDelete: vi.fn(),
    },
  },
}))

import { connection, pendingCount, isSyncing } from '../services/syncManager'

describe('SyncIndicator', () => {
  it('applies the synced class when online with no pending', () => {
    connection.value = 'online'
    pendingCount.value = 0
    isSyncing.value = false
    const wrapper = mount(SyncIndicator)
    expect(wrapper.find('.sync-indicator').classes()).toContain('synced')
  })

  it('applies the syncing class when syncing', () => {
    isSyncing.value = true
    const wrapper = mount(SyncIndicator)
    expect(wrapper.find('.sync-indicator').classes()).toContain('syncing')
    isSyncing.value = false
  })

  it('applies the offline class when offline', () => {
    connection.value = 'offline'
    pendingCount.value = 0
    const wrapper = mount(SyncIndicator)
    expect(wrapper.find('.sync-indicator').classes()).toContain('offline')
  })

  it('applies the pending class when online with pending items', () => {
    connection.value = 'online'
    pendingCount.value = 3
    isSyncing.value = false
    const wrapper = mount(SyncIndicator)
    expect(wrapper.find('.sync-indicator').classes()).toContain('pending')
  })

  it('shows pending count badge when items are pending', () => {
    connection.value = 'online'
    pendingCount.value = 5
    isSyncing.value = false
    const wrapper = mount(SyncIndicator)
    expect(wrapper.find('.badge').text()).toBe('5')
  })

  it('weak signal: its own class and label, the count still shown', () => {
    connection.value = 'weak'
    pendingCount.value = 2
    isSyncing.value = false
    const wrapper = mount(SyncIndicator)
    const button = wrapper.find('.sync-indicator')
    expect(button.classes()).toContain('weak')
    expect(button.attributes('title')).toBe('sync.weakPending')
    expect(wrapper.find('.badge').text()).toBe('2')
    connection.value = 'online'
    pendingCount.value = 0
  })

  it('always renders the dot element', () => {
    connection.value = 'online'
    pendingCount.value = 0
    isSyncing.value = false
    const wrapper = mount(SyncIndicator)
    expect(wrapper.find('.dot').exists()).toBe(true)
  })
})
