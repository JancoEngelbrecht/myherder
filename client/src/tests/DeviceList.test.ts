// Phase 35: one line per device, with an Up to date / Behind / Old version badge.
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DeviceList, { type DeviceRow } from '../components/molecules/DeviceList.vue'

function row(overrides: Partial<DeviceRow> = {}): DeviceRow {
  return {
    user_id: 'u1',
    device_id: Math.random().toString(36),
    platform: 'Android 14',
    browser: 'Chrome 131',
    installed: true,
    app_version: '2026-12-29.1442-abc1234',
    status: 'current',
    first_seen_at: '2026-12-29T10:00:00.000Z',
    last_seen_at: '2026-12-29T12:00:00.000Z',
    ...overrides,
  }
}

describe('DeviceList', () => {
  it('shows a badge per status, none for unknown', () => {
    const wrapper = mount(DeviceList, {
      props: {
        devices: [
          row({ status: 'current' }),
          row({ status: 'behind' }),
          row({ status: 'old', app_version: null }),
          row({ status: 'unknown' }),
        ],
      },
    })
    const badges = wrapper.findAll('.badge')
    expect(badges.map((b) => b.attributes('data-status'))).toEqual(['current', 'behind', 'old'])
    expect(badges[0].classes()).toContain('badge-active')
    expect(badges[1].classes()).toContain('badge-dry')
    expect(badges[2].classes()).toContain('badge-sick')
  })

  it('names the device and its version', () => {
    const wrapper = mount(DeviceList, { props: { devices: [row()] } })
    expect(wrapper.find('.device-name').text()).toBe('Android 14 · Chrome 131')
    expect(wrapper.find('.device-meta').text()).toContain('2026-12-29.1442-abc1234')
    expect(wrapper.find('.device-meta').text()).toContain('devices.installed')
  })

  it('an unreadable device and a browser tab', () => {
    const wrapper = mount(DeviceList, {
      props: { devices: [row({ platform: null, browser: null, installed: false })] },
    })
    expect(wrapper.find('.device-name').text()).toBe('devices.unknownDevice')
    expect(wrapper.find('.device-meta').text()).toContain('devices.browser')
  })

  it('shows farm and user only when asked', () => {
    const devices = [row({ farm_name: 'Angora', username: 'kirslee' })]
    expect(mount(DeviceList, { props: { devices } }).find('.device-who').exists()).toBe(false)
    const wrapper = mount(DeviceList, { props: { devices, showUser: true } })
    expect(wrapper.find('.device-who').text()).toBe('Angora · @kirslee')
  })

  it('says so when there are none', () => {
    const wrapper = mount(DeviceList, { props: { devices: [] } })
    expect(wrapper.find('.device-none').text()).toBe('devices.none')
  })
})
