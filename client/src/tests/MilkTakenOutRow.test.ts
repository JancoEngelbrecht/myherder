import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import MilkTakenOutRow from '../components/molecules/MilkTakenOutRow.vue'
import { canChangeTakenOut } from '../utils/milkTakenOut'

const row = {
  id: 't1',
  recording_date: '2026-12-23',
  session: 'morning',
  litres: '5.50',
  reason: 'other',
  note: 'For the dogs',
  recorded_by: 'u1',
  recorded_by_name: 'Sipho',
}
const mountRow = (props: Record<string, unknown> = {}) =>
  mount(MilkTakenOutRow, { props: { row, ...props } })

describe('MilkTakenOutRow', () => {
  it('shows litres, reason, note and who', () => {
    const text = mountRow().text()
    expect(text).toContain('5.5 L')
    expect(text).toContain('milkTakenOut.reasons.other')
    expect(text).toContain('For the dogs')
    expect(text).toContain('milkTakenOut.by')
  })

  it('edit and delete are switched on separately', () => {
    expect(mountRow().find('[data-taken-out-edit]').exists()).toBe(false)
    expect(mountRow().find('[data-taken-out-delete]').exists()).toBe(false)
    const deleteOnly = mountRow({ canDelete: true })
    expect(deleteOnly.find('[data-taken-out-edit]').exists()).toBe(false)
    expect(deleteOnly.find('[data-taken-out-delete]').exists()).toBe(true)
    const both = mountRow({ canEdit: true, canDelete: true })
    expect(both.find('[data-taken-out-edit]').exists()).toBe(true)
  })

  it('emits the row on edit and delete', async () => {
    const w = mountRow({ canEdit: true, canDelete: true })
    await w.find('[data-taken-out-edit]').trigger('click')
    await w.find('[data-taken-out-delete]').trigger('click')
    expect(w.emitted('edit')![0]).toEqual([row])
    expect(w.emitted('delete')![0]).toEqual([row])
  })

  it('shows the date and session only for a list across days', () => {
    expect(mountRow().find('[data-taken-out-when]').exists()).toBe(false)
    const w = mountRow({ showWhen: true })
    expect(w.find('[data-taken-out-when]').text()).toContain('23 Dec 2026')
    expect(w.find('[data-taken-out-when]').text()).toContain('milkHistory.morning')
  })
})

describe('canChangeTakenOut', () => {
  it('own entry or admin', () => {
    expect(canChangeTakenOut(row, { id: 'u1' }, false)).toBe(true)
    expect(canChangeTakenOut(row, { id: 'u2' }, false)).toBe(false)
    expect(canChangeTakenOut(row, { id: 'u2' }, true)).toBe(true)
    expect(canChangeTakenOut({ recorded_by: null }, { id: undefined }, false)).toBe(false)
  })
})
