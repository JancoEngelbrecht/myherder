import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'

import BreedingAlertsSettingsView from '../views/admin/BreedingAlertsSettingsView.vue'

describe('BreedingAlertsSettingsView', () => {
  it('shows the alert settings under a header that goes back to Settings', () => {
    const wrapper = mount(BreedingAlertsSettingsView, {
      global: { stubs: { AppHeader: true, BreedingAlertSettings: true } },
    })
    const header = wrapper.findComponent({ name: 'AppHeader' })
    expect(header.props('title')).toBe('settings.alerts.title')
    expect(header.props('backTo')).toBe('/settings')
    expect(wrapper.findComponent({ name: 'BreedingAlertSettings' }).exists()).toBe(true)
  })
})
