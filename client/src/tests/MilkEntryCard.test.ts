import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import MilkEntryCard from '../components/molecules/MilkEntryCard.vue'

const activeCow = {
  id: 'cow-1',
  tag_number: 'MH-001',
  name: 'Bessie',
  sex: 'female',
  status: 'active',
}

const noNameCow = { ...activeCow, name: null }

const savedRecord = {
  id: 'rec-1',
  animal_id: 'cow-1',
  litres: 12.5,
  milk_discarded: false,
}

function mountCard(propsOverride = {}) {
  return mount(MilkEntryCard, {
    props: {
      cow: activeCow,
      record: null,
      syncStatus: 'idle',
      onWithdrawal: false,
      withdrawalUntil: null,
      ...propsOverride,
    },
  })
}

describe('MilkEntryCard', () => {
  // ─── Rendering ────────────────────────────────────────────────────────────

  it('renders the cow tag number', () => {
    const wrapper = mountCard()
    expect(wrapper.text()).toContain('MH-001')
  })

  it('renders the cow name when present', () => {
    const wrapper = mountCard()
    expect(wrapper.text()).toContain('Bessie')
  })

  it('does not render a name span when cow has no name', () => {
    const wrapper = mountCard({ cow: noNameCow })
    expect(wrapper.find('.cow-name').exists()).toBe(false)
  })

  // ─── Withdrawal banner ────────────────────────────────────────────────────

  it('shows the withdrawal banner when onWithdrawal=true', () => {
    const wrapper = mountCard({
      onWithdrawal: true,
      withdrawalUntil: '2026-03-01T00:00:00.000Z',
    })
    expect(wrapper.find('.withdrawal-banner').exists()).toBe(true)
  })

  it('hides the withdrawal banner when onWithdrawal=false', () => {
    const wrapper = mountCard()
    expect(wrapper.find('.withdrawal-banner').exists()).toBe(false)
  })

  it('applies card-withdrawal class when cow is on withdrawal', () => {
    const wrapper = mountCard({ onWithdrawal: true })
    expect(wrapper.find('.milk-entry-card').classes()).toContain('card-withdrawal')
  })

  // ─── Input behaviour ──────────────────────────────────────────────────────

  it('shows the record litres as input value for active cows', () => {
    const wrapper = mountCard({ record: savedRecord })
    expect(Number(wrapper.find('input').element.value)).toBe(12.5)
  })

  it('shows empty input when there is no record', () => {
    const wrapper = mountCard({ record: null })
    expect(wrapper.find('input').element.value).toBe('')
  })

  it('input max attribute is 999.99', () => {
    const wrapper = mountCard()
    expect(wrapper.find('input').attributes('max')).toBe('999.99')
  })

  // ─── handleInput / update emit ────────────────────────────────────────────

  it('emits update with the parsed number on valid input', async () => {
    const wrapper = mountCard()
    const input = wrapper.find('input')
    await input.setValue('15.5')
    await input.trigger('input')
    expect(wrapper.emitted('update')).toBeTruthy()
    expect(wrapper.emitted('update')[0]).toEqual([15.5])
  })

  it('emits update(null) when the field is cleared (no record, not 0 L)', async () => {
    const wrapper = mountCard({ record: savedRecord })
    const input = wrapper.find('input[type="number"]')
    await input.setValue('')

    expect(wrapper.emitted('update')).toBeTruthy()
    expect(wrapper.emitted('update')[0]).toEqual([null])
  })

  it('emits update(0) when 0 is typed on purpose', async () => {
    const wrapper = mountCard()
    const input = wrapper.find('input[type="number"]')
    await input.setValue('0')

    expect(wrapper.emitted('update')[0]).toEqual([0])
  })

  it('shows a Removed badge when syncStatus is removed', () => {
    const wrapper = mountCard({ syncStatus: 'removed' })
    expect(wrapper.find('.sync-badge').text()).toContain('Removed')
  })

  it('does not emit update for negative values', async () => {
    const wrapper = mountCard()
    const input = wrapper.find('input')
    await input.setValue('-5')
    await input.trigger('input')
    expect(wrapper.emitted('update')).toBeFalsy()
  })

  // ─── Sync badge ───────────────────────────────────────────────────────────

  it('shows no badge text when syncStatus is idle', () => {
    const wrapper = mountCard({ syncStatus: 'idle' })
    expect(wrapper.find('.sync-badge').text()).toBe('')
  })

  it('applies status-saving class when syncStatus is saving', () => {
    const wrapper = mountCard({ syncStatus: 'saving' })
    expect(wrapper.find('.sync-badge').classes()).toContain('status-saving')
  })

  it('applies status-saved class when syncStatus is saved', () => {
    const wrapper = mountCard({ syncStatus: 'saved' })
    expect(wrapper.find('.sync-badge').classes()).toContain('status-saved')
  })

  it('applies status-error class when syncStatus is error', () => {
    const wrapper = mountCard({ syncStatus: 'error' })
    expect(wrapper.find('.sync-badge').classes()).toContain('status-error')
  })

  it('disables the litres input when readonly', () => {
    expect(mountCard({ readonly: true }).find('input').attributes('disabled')).toBeDefined()
    expect(mountCard().find('input').attributes('disabled')).toBeUndefined()
  })

  // ─── Sample number (Phase 20F) ────────────────────────────────────────────

  it('emits update-sample with the typed sample number', async () => {
    const wrapper = mountCard({ record: savedRecord })
    await wrapper.find('.sample-input').setValue('A-0042')
    expect(wrapper.emitted('update-sample')[0]).toEqual(['A-0042'])
    expect(wrapper.emitted('update')).toBeFalsy()
  })

  it('keeps the litres box as the first input', () => {
    expect(mountCard().find('input').classes()).toContain('litres-input')
  })

  it('fills the sample box from the record', () => {
    const wrapper = mountCard({ record: { ...savedRecord, sample_number: 'B12' } })
    expect((wrapper.find('.sample-input').element as HTMLInputElement).value).toBe('B12')
  })

  it('disables the sample input when readonly', () => {
    expect(mountCard({ readonly: true }).find('.sample-input').attributes('disabled')).toBeDefined()
    expect(mountCard().find('.sample-input').attributes('disabled')).toBeUndefined()
  })

  it('shows the duplicate warning when duplicateSample is set', () => {
    const record = { ...savedRecord, sample_number: 'B12' }
    expect(mountCard({ record, duplicateSample: true }).find('.sample-warning').exists()).toBe(true)
    expect(mountCard({ record }).find('.sample-warning').exists()).toBe(false)
  })

  it('hints to enter litres when a sample number has no litres yet', () => {
    const draft = { id: 'rec-2', animal_id: 'cow-1', sample_number: 'B12' }
    expect(mountCard({ record: draft }).text()).toContain('milkRecording.sampleNeedsLitres')
    const saved = { ...savedRecord, sample_number: 'B12' }
    expect(mountCard({ record: saved }).text()).not.toContain('milkRecording.sampleNeedsLitres')
  })
})
