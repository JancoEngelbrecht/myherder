import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))
vi.mock('../services/syncManager', () => ({
  connection: { value: 'online' },
  WRITE_TIMEOUT_MS: 8000,
  noteUnreachable: vi.fn(),
  hasPending: vi.fn().mockResolvedValue(false),
  isOfflineError: vi.fn().mockReturnValue(false),
  enqueue: vi.fn(),
}))
vi.mock('../db/indexedDB', () => ({
  default: { medications: { put: vi.fn(), get: vi.fn(), toArray: vi.fn() } },
}))

import MedicationQuickAddDialog from '../components/molecules/MedicationQuickAddDialog.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'

const api = _api as unknown as MockedApi

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
})

describe('MedicationQuickAddDialog', () => {
  it('renders nothing while closed', () => {
    const wrapper = mount(MedicationQuickAddDialog, { props: { show: false } })
    expect(wrapper.find('.dialog').exists()).toBe(false)
  })

  it('starts with an empty form each time it opens and focuses the name', async () => {
    const wrapper = mount(MedicationQuickAddDialog, {
      props: { show: false },
      attachTo: document.body,
    })
    await wrapper.setProps({ show: true })
    await flushPromises()
    expect(document.activeElement?.id).toBe('quick-med-name')

    await wrapper.find('#quick-med-name').setValue('Half typed')
    await wrapper.setProps({ show: false })
    await wrapper.setProps({ show: true })
    await flushPromises()
    expect((wrapper.find('#quick-med-name').element as HTMLInputElement).value).toBe('')
    wrapper.unmount()
  })

  it('emits cancel on Escape and on the cancel button', async () => {
    const wrapper = mount(MedicationQuickAddDialog, { props: { show: true } })
    await wrapper.find('.dialog-overlay').trigger('keydown', { key: 'Escape' })
    await wrapper.find('.btn-secondary').trigger('click')
    expect(wrapper.emitted('cancel')).toHaveLength(2)
  })

  it('emits saved with the created medication', async () => {
    api.post.mockImplementation((_url, body) => Promise.resolve({ data: { ...body } }))
    const wrapper = mount(MedicationQuickAddDialog, { props: { show: true } })
    await wrapper.find('#quick-med-name').setValue('Pen')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const saved = wrapper.emitted('saved')?.[0]?.[0] as Record<string, unknown>
    expect(saved.name).toBe('Pen')
    expect(saved.id).toEqual(expect.any(String))
  })
})
