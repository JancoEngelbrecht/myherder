import { describe, it, expect } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import DateTimeInput from '../components/molecules/DateTimeInput.vue'

// Wires v-model like a parent would
function mountInput(props: Record<string, unknown> = {}) {
  const wrapper = mount(DateTimeInput, {
    props: {
      modelValue: '',
      id: 'when',
      ...props,
      'onUpdate:modelValue': (value: string) => wrapper.setProps({ modelValue: value }),
    },
  })
  return wrapper
}

type Wrapper = VueWrapper<any>
const dateText = (w: Wrapper) => w.find('#when')
const timeField = (w: Wrapper) => w.find('#when-time')
const lastEmitted = (w: Wrapper) => {
  const calls = w.emitted('update:modelValue') || []
  return calls.length ? calls[calls.length - 1][0] : undefined
}

describe('DateTimeInput', () => {
  it('shows a local datetime as dd/mm/yyyy plus HH:mm', () => {
    const wrapper = mountInput({ modelValue: '2026-12-15T09:14' })
    expect((dateText(wrapper).element as HTMLInputElement).value).toBe('15/12/2026')
    expect((timeField(wrapper).element as HTMLInputElement).value).toBe('09:14')
    expect(timeField(wrapper).attributes('type')).toBe('time')
  })

  it('emits YYYY-MM-DDTHH:mm when the date changes', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-15T09:14' })
    await dateText(wrapper).setValue('01/12/2026')
    expect(lastEmitted(wrapper)).toBe('2026-12-01T09:14')
  })

  it('emits when the time changes', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-15T09:14' })
    await timeField(wrapper).setValue('17:30')
    expect(lastEmitted(wrapper)).toBe('2026-12-15T17:30')
  })

  it('fills 00:00 when a date is entered with no time', async () => {
    const wrapper = mountInput()
    await dateText(wrapper).setValue('01/12/2026')
    expect((timeField(wrapper).element as HTMLInputElement).value).toBe('00:00')
    expect(lastEmitted(wrapper)).toBe('2026-12-01T00:00')
  })

  it("emits '' while the date is half typed, keeping the time", async () => {
    const wrapper = mountInput({ modelValue: '2026-12-15T09:14' })
    await dateText(wrapper).setValue('15/12/20')
    expect(lastEmitted(wrapper)).toBe('')
    expect((timeField(wrapper).element as HTMLInputElement).value).toBe('09:14')
    await dateText(wrapper).setValue('15/12/2025')
    expect(lastEmitted(wrapper)).toBe('2025-12-15T09:14')
  })

  it('rejects a later time on the max day, and a later day', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-15T09:00', max: '2026-12-15T10:00' })
    await timeField(wrapper).setValue('11:00')
    expect(lastEmitted(wrapper)).toBe('')
    expect(wrapper.find('.datetime-error').text()).toBe('dateInput.timeTooLate')
    expect((timeField(wrapper).element as HTMLInputElement).checkValidity()).toBe(false)

    await timeField(wrapper).setValue('09:30')
    expect(lastEmitted(wrapper)).toBe('2026-12-15T09:30')
    expect(wrapper.find('.datetime-error').exists()).toBe(false)

    await dateText(wrapper).setValue('16/12/2026')
    expect(lastEmitted(wrapper)).toBe('')
  })

  it('allows a late time on an earlier day', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14T09:00', max: '2026-12-15T10:00' })
    await timeField(wrapper).setValue('23:00')
    expect(lastEmitted(wrapper)).toBe('2026-12-14T23:00')
  })

  it('follows a new value or a reset from the parent', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-15T09:14' })
    await wrapper.setProps({ modelValue: '2027-01-02T06:05' })
    expect((dateText(wrapper).element as HTMLInputElement).value).toBe('02/01/2027')
    expect((timeField(wrapper).element as HTMLInputElement).value).toBe('06:05')
    await wrapper.setProps({ modelValue: '' })
    expect((dateText(wrapper).element as HTMLInputElement).value).toBe('')
    expect((timeField(wrapper).element as HTMLInputElement).value).toBe('')
  })

  it('passes required and disabled to both parts', () => {
    const wrapper = mountInput({ required: true, disabled: true })
    for (const field of [dateText(wrapper), timeField(wrapper)]) {
      expect(field.attributes('required')).toBeDefined()
      expect(field.attributes('disabled')).toBeDefined()
    }
  })

  it('flags a cleared time instead of silently emptying the value', async () => {
    // Not required: an optional field (announcements) must still not lose its date
    const wrapper = mountInput({ modelValue: '2026-12-15T09:14' })
    await timeField(wrapper).setValue('')
    expect(lastEmitted(wrapper)).toBe('')
    expect(wrapper.find('.datetime-error').text()).toBe('common.required')
    expect((timeField(wrapper).element as HTMLInputElement).checkValidity()).toBe(false)
    expect((dateText(wrapper).element as HTMLInputElement).value).toBe('15/12/2026')
  })

  it('rejects an earlier time on the min day', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-15T09:00', min: '2026-12-15T08:00' })
    await timeField(wrapper).setValue('07:30')
    expect(lastEmitted(wrapper)).toBe('')
    expect(wrapper.find('.datetime-error').text()).toBe('dateInput.timeTooEarly')
    await timeField(wrapper).setValue('08:00')
    expect(lastEmitted(wrapper)).toBe('2026-12-15T08:00')
  })

  it('an empty optional field is valid', () => {
    const wrapper = mountInput()
    expect((timeField(wrapper).element as HTMLInputElement).checkValidity()).toBe(true)
    expect(wrapper.find('.datetime-error').exists()).toBe(false)
  })
})
