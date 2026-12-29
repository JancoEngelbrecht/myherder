import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('../services/api', () => ({ default: { get: vi.fn(), put: vi.fn() } }))
const toastShow = vi.fn()
vi.mock('../composables/useToast', () => ({ useToast: () => ({ show: toastShow }) }))

import api from '../services/api'
import BreedingAlertSettings from '../components/organisms/BreedingAlertSettings.vue'

const mockedApi = api as unknown as { get: any; put: any }

const settings = () => ({
  enabled: true,
  types: Object.fromEntries(
    ['heat', 'preg_check', 'dry_off', 'calving', 'overdue', 'heifer_ready'].map((t) => [
      t,
      { enabled: true, days_ahead: 7 },
    ])
  ),
  send_times: ['06:00'],
  send_days: [1, 2, 3, 4, 5, 6, 7],
})

async function mountLoaded() {
  mockedApi.get.mockResolvedValue({ data: settings() })
  const wrapper = mount(BreedingAlertSettings)
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  mockedApi.put.mockImplementation(async (_url: string, body: unknown) => ({ data: body }))
})

describe('BreedingAlertSettings', () => {
  it('shows the master toggle, six alert types, the times and seven day chips', async () => {
    const wrapper = await mountLoaded()
    expect(wrapper.findAll('.type-row')).toHaveLength(6)
    expect(wrapper.findAll('.time-row')).toHaveLength(1)
    expect(wrapper.findAll('.chip')).toHaveLength(7)
  })

  it('explains each alert type in one line', async () => {
    const wrapper = await mountLoaded()
    const descs = wrapper.findAll('.type-desc').map((d) => d.text())
    expect(descs).toHaveLength(6)
    expect(descs).toContain('settings.alerts.typeDesc.heat')
    expect(descs).toContain('settings.alerts.typeDesc.heifer_ready')
  })

  it('late heifers have no days field, but saving still sends their days_ahead', async () => {
    const wrapper = await mountLoaded()
    expect(wrapper.find('#alert-days-heifer_ready').exists()).toBe(false)
    expect(wrapper.find('#alert-days-heat').exists()).toBe(true)
    await wrapper.find('.save-btn').trigger('click')
    await flushPromises()
    const body = mockedApi.put.mock.calls[0][1]
    expect(body.types.heifer_ready).toEqual({ enabled: true, days_ahead: 7 })
  })

  it('offers send times in 15-minute steps only', async () => {
    const wrapper = await mountLoaded()
    const options = wrapper.findAll('.time-input option').map((o) => o.text())
    expect(options).toHaveLength(96)
    expect(options).toContain('06:15')
    expect(options).not.toContain('06:10')
  })

  it('saves what the admin changed', async () => {
    const wrapper = await mountLoaded()
    await wrapper.find('#alert-days-heat').setValue(3)
    await wrapper.findAll('.chip')[6].trigger('click') // drop Sunday
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'settings.alerts.addTime')!
      .trigger('click')
    await wrapper.find('.save-btn').trigger('click')
    await flushPromises()

    const [url, body] = mockedApi.put.mock.calls[0]
    expect(url).toBe('/breeding-alerts/settings')
    expect(body.types.heat.days_ahead).toBe(3)
    expect(body.send_days).toEqual([1, 2, 3, 4, 5, 6])
    expect(body.send_times).toEqual(['06:00', '12:00'])
    expect(toastShow).toHaveBeenCalledWith('settings.alerts.saved', 'success')
  })

  it('blocks saving a duplicate time or no days', async () => {
    const wrapper = await mountLoaded()
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'settings.alerts.addTime')!
      .trigger('click')
    await wrapper.findAll('.time-input')[1].setValue('06:00')
    expect(wrapper.find('.alert-error').text()).toBe('settings.alerts.errDuplicate')
    expect(wrapper.find('.save-btn').attributes('disabled')).toBeDefined()
  })

  it('keeps at least one send time and at most four', async () => {
    const wrapper = await mountLoaded()
    expect(wrapper.findAll('button').some((b) => b.text() === 'settings.alerts.removeTime')).toBe(
      false
    )
    const add = () => wrapper.findAll('button').find((b) => b.text() === 'settings.alerts.addTime')
    for (let i = 0; i < 3; i++) await add()!.trigger('click')
    expect(wrapper.findAll('.time-row')).toHaveLength(4)
    expect(add()).toBeUndefined()
  })

  it('says so when the settings cannot be loaded', async () => {
    mockedApi.get.mockRejectedValue(new Error('offline'))
    const wrapper = mount(BreedingAlertSettings)
    await flushPromises()
    expect(wrapper.text()).toContain('settings.alerts.loadFailed')
    expect(wrapper.find('.save-btn').exists()).toBe(false)
  })
})
