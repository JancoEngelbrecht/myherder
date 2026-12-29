import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import AnimalNumberingSettings from '../components/organisms/AnimalNumberingSettings.vue'
import { useFarmSettingsStore } from '../stores/farmSettings'

const mockGet = vi.fn()
const mockPatch = vi.fn()
vi.mock('../services/api', () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    patch: (...args: unknown[]) => mockPatch(...args),
  },
}))

const yy = String(new Date().getFullYear() % 100).padStart(2, '0')

async function mountWith(settings: Record<string, string>) {
  localStorage.setItem('farm_id', 'farm-1')
  mockGet.mockResolvedValue({ data: settings })
  await useFarmSettingsStore().load()
  const wrapper = mount(AnimalNumberingSettings)
  await flushPromises()
  return wrapper
}

describe('AnimalNumberingSettings', () => {
  beforeEach(() => {
    localStorage.clear()
    mockGet.mockReset()
    mockPatch.mockReset().mockResolvedValue({ data: {} })
  })

  it('fills the boxes from the farm settings and shows the next numbers', async () => {
    const wrapper = await mountWith({
      tag_pattern_female: '{YY}{SEQ:2}',
      name_pattern_female: '{YY}{SEQ:3}',
      tag_pattern_male: 'BUL-{YY}{SEQ:2}',
    })
    const female = wrapper.find('[data-pattern="tag_pattern_female"]').element as HTMLInputElement
    expect(female.value).toBe('{YY}{SEQ:2}')
    const fem = wrapper.find('[data-example="female"]')
    expect(fem.attributes('data-example-tag')).toBe(`${yy}01`)
    expect(fem.attributes('data-example-name')).toBe(`${yy}001`)
    expect(wrapper.find('[data-example="male"]').attributes('data-example-tag')).toBe(`BUL-${yy}01`)
  })

  it('updates the example while typing and saves all four patterns on blur', async () => {
    const wrapper = await mountWith({})
    expect(wrapper.find('[data-example="male"]').exists()).toBe(false)
    const input = wrapper.find('[data-pattern="tag_pattern_male"]')
    await input.setValue(' BUL-{YY}{SEQ:2} ')
    expect(wrapper.find('[data-example="male"]').attributes('data-example-tag')).toBe(`BUL-${yy}01`)
    await input.trigger('blur')
    await flushPromises()
    expect(mockPatch).toHaveBeenCalledWith('/settings', {
      tag_pattern_female: '',
      name_pattern_female: '',
      tag_pattern_male: 'BUL-{YY}{SEQ:2}',
      name_pattern_male: '',
    })
  })

  it('shows an error and does not save an invalid pattern', async () => {
    const wrapper = await mountWith({})
    const input = wrapper.find('[data-pattern="tag_pattern_female"]')
    await input.setValue('{XX}{SEQ:2}')
    await input.trigger('blur')
    await flushPromises()
    expect(wrapper.text()).toContain('settings.numbering.errors.unknown_block')
    expect(mockPatch).not.toHaveBeenCalled()
  })

  it('does not save when nothing changed', async () => {
    const wrapper = await mountWith({ tag_pattern_female: '{YY}{SEQ:2}' })
    await wrapper.find('[data-pattern="tag_pattern_female"]').trigger('blur')
    await flushPromises()
    expect(mockPatch).not.toHaveBeenCalled()
  })

  it('a settings reload coming back does not wipe a box the admin is typing in', async () => {
    const wrapper = await mountWith({ tag_pattern_female: '{YY}{SEQ:2}' })
    const male = wrapper.find('[data-pattern="tag_pattern_male"]')
    await male.setValue('BUL-{YY}{SEQ:2}')

    // A slow read (e.g. after saving another box) lands now
    mockGet.mockResolvedValue({ data: { tag_pattern_female: '{YYYY}{SEQ:3}' } })
    await useFarmSettingsStore().load()
    await flushPromises()

    expect((male.element as HTMLInputElement).value).toBe('BUL-{YY}{SEQ:2}')
    const female = wrapper.find('[data-pattern="tag_pattern_female"]').element as HTMLInputElement
    expect(female.value).toBe('{YYYY}{SEQ:3}')

    await male.trigger('blur')
    await flushPromises()
    expect(mockPatch).toHaveBeenCalledWith(
      '/settings',
      expect.objectContaining({ tag_pattern_male: 'BUL-{YY}{SEQ:2}' })
    )
  })
})
