import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import MedicationFormFields, {
  emptyMedicationForm,
  toMedicationPayload,
} from '../components/molecules/MedicationFormFields.vue'

function mountFields(props: Record<string, unknown> = {}) {
  const form = emptyMedicationForm()
  const wrapper = mount(MedicationFormFields, { props: { modelValue: form, ...props } })
  return { wrapper, form }
}

describe('MedicationFormFields', () => {
  it('writes typed values into the bound form', async () => {
    const { wrapper, form } = mountFields()
    await wrapper.find('#med-name').setValue('Penicillin')
    await wrapper.find('#milk-hours').setValue('72')
    await wrapper.find('#meat-days').setValue('14')
    expect(form.name).toBe('Penicillin')
    expect(form.withdrawal_milk_hours).toBe(72)
    expect(form.withdrawal_meat_days).toBe(14)
  })

  it('says a withdrawal change reaches animals on it now, only when editing', () => {
    expect(mountFields().wrapper.find('.withdrawal-follow-hint').exists()).toBe(false)
    const { wrapper } = mountFields({ showFollowHint: true })
    expect(wrapper.find('.withdrawal-follow-hint').text()).toContain('medications.withdrawalHint')
  })

  it('prefixes every id when asked', () => {
    const { wrapper } = mountFields({ idPrefix: 'quick-' })
    expect(wrapper.find('#quick-med-name').exists()).toBe(true)
    expect(wrapper.find('#quick-meat-days').exists()).toBe(true)
    expect(wrapper.find('#med-name').exists()).toBe(false)
  })

  it('marks the server-required fields required', () => {
    const { wrapper } = mountFields()
    for (const id of ['#med-name', '#milk-hours', '#meat-days']) {
      expect(wrapper.find(id).attributes('required')).toBeDefined()
    }
  })
})

describe('toMedicationPayload', () => {
  it('turns empty optional text and dosage into null', () => {
    const payload = toMedicationPayload({
      ...emptyMedicationForm(),
      name: 'Pen',
      default_dosage: '',
    })
    expect(payload).toEqual({
      name: 'Pen',
      active_ingredient: null,
      withdrawal_milk_hours: 0,
      withdrawal_milk_days: 0,
      withdrawal_meat_hours: 0,
      withdrawal_meat_days: 0,
      default_dosage: null,
      unit: null,
      notes: null,
      is_active: true,
    })
  })

  it('keeps a zero dosage and filled fields', () => {
    const payload = toMedicationPayload({
      ...emptyMedicationForm(),
      name: 'Pen',
      default_dosage: 0,
      unit: 'ml',
      is_active: false,
    })
    expect(payload.default_dosage).toBe(0)
    expect(payload.unit).toBe('ml')
    expect(payload.is_active).toBe(false)
  })
})
