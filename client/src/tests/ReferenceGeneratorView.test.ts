import { describe, it, expect, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ReferenceGeneratorView from '../views/admin/ReferenceGeneratorView.vue'

const mockGet = vi.fn().mockResolvedValue({ data: { tag_pattern_female: '{YY}{SEQ:2}' } })
vi.mock('../services/api', () => ({
  default: { get: (...args: unknown[]) => mockGet(...args), patch: vi.fn() },
}))

describe('ReferenceGeneratorView', () => {
  it('shows the numbering section under a header that goes back to Settings', async () => {
    const wrapper = mount(ReferenceGeneratorView, {
      global: { stubs: { AppHeader: true } },
    })
    await flushPromises()
    const header = wrapper.findComponent({ name: 'AppHeader' })
    expect(header.props('title')).toBe('settings.numbering.title')
    expect(header.props('backTo')).toBe('/settings')
    expect(mockGet).toHaveBeenCalledWith('/settings')
    const box = wrapper.find('[data-pattern="tag_pattern_female"]').element as HTMLInputElement
    expect(box.value).toBe('{YY}{SEQ:2}')
  })
})
