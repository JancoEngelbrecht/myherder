import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
const toastShow = vi.fn()
vi.mock('../composables/useToast', () => ({ useToast: () => ({ show: toastShow }) }))
vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))
vi.mock('../services/offlineWrite', () => ({ writeThrough: vi.fn() }))
vi.mock('../db/indexedDB', () => ({
  default: {
    breedingAlertMutes: {
      toArray: vi.fn().mockResolvedValue([]),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
  },
}))

import AlertMuteToggles from '../components/molecules/AlertMuteToggles.vue'
import { useBreedingAlertsStore } from '../stores/breedingAlerts'
import { writeThrough } from '../services/offlineWrite'

const ANIMAL = '11111111-1111-4111-8111-111111111111'
const TYPES = ['heat', 'calving']

function mountToggles() {
  return mount(AlertMuteToggles, { props: { animalId: ANIMAL, types: TYPES } })
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  ;(writeThrough as any).mockResolvedValue({ result: null, queued: true })
})

describe('AlertMuteToggles', () => {
  it('shows one toggle per type, all on (alerts on) when nothing is muted', async () => {
    const wrapper = mountToggles()
    await flushPromises()
    const boxes = wrapper.findAll('input[type=checkbox]')
    expect(boxes).toHaveLength(2)
    expect(boxes.every((b) => (b.element as HTMLInputElement).checked)).toBe(true)
  })

  it('shows a muted type as off', async () => {
    const store = useBreedingAlertsStore()
    store.mutes = [{ id: 'm', animal_id: ANIMAL, event_type: 'calving' }]
    const wrapper = mountToggles()
    await flushPromises()
    const boxes = wrapper.findAll('input[type=checkbox]')
    expect((boxes[0].element as HTMLInputElement).checked).toBe(true)
  })

  it('switching a type off mutes it, switching it on unmutes it', async () => {
    const wrapper = mountToggles()
    await flushPromises()
    const store = useBreedingAlertsStore()
    await wrapper.findAll('input[type=checkbox]')[0].trigger('change')
    await flushPromises()
    expect(store.isMuted(ANIMAL, 'heat')).toBe(true)
    expect((writeThrough as any).mock.calls[0][0]).toMatchObject({ action: 'create' })

    await wrapper.findAll('input[type=checkbox]')[0].trigger('change')
    await flushPromises()
    expect(store.isMuted(ANIMAL, 'heat')).toBe(false)
    expect((writeThrough as any).mock.calls[1][0]).toMatchObject({ action: 'delete' })
  })

  it('tells the user when saving fails', async () => {
    ;(writeThrough as any).mockRejectedValue(new Error('boom'))
    const wrapper = mountToggles()
    await flushPromises()
    await wrapper.findAll('input[type=checkbox]')[0].trigger('change')
    await flushPromises()
    expect(toastShow).toHaveBeenCalledWith(expect.any(String), 'error')
  })
})
