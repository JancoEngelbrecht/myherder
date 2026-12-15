import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import ToastMessage from '../components/molecules/ToastMessage.vue'
import { useToast } from '../composables/useToast'

describe('ToastMessage', () => {
  beforeEach(() => {
    useToast().toasts.value = []
    document.body.innerHTML = ''
  })

  it('renders an action button that runs it and dismisses the toast', async () => {
    const onClick = vi.fn()
    const wrapper = mount(ToastMessage, { attachTo: document.body })
    useToast().show('Saved', 'success', 0, { label: 'Undo', onClick })
    await wrapper.vm.$nextTick()

    const btn = document.body.querySelector('[data-test="toast-action"]') as HTMLElement
    expect(btn.textContent).toContain('Undo')
    btn.click()
    await wrapper.vm.$nextTick()

    expect(onClick).toHaveBeenCalledTimes(1)
    expect(useToast().toasts.value).toHaveLength(0)
    wrapper.unmount()
  })

  it('shows no action button for a plain toast', async () => {
    const wrapper = mount(ToastMessage, { attachTo: document.body })
    useToast().show('Plain', 'error', 0)
    await wrapper.vm.$nextTick()
    expect(document.body.querySelector('[data-test="toast-action"]')).toBeNull()
    wrapper.unmount()
  })
})
