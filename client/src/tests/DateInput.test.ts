import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import DateInput from '../components/molecules/DateInput.vue'

// Wires v-model like a parent would, so the prop follows each emitted value
function mountInput(props: Record<string, unknown> = {}) {
  const wrapper = mount(DateInput, {
    props: {
      modelValue: '',
      ...props,
      'onUpdate:modelValue': (value: string) => wrapper.setProps({ modelValue: value }),
    },
  })
  return wrapper
}

const textInput = (wrapper) => wrapper.find('input.date-input-text')
const nativeInput = (wrapper) => wrapper.find('input[type="date"]')
const lastEmitted = (wrapper, event = 'update:modelValue') => {
  const calls = wrapper.emitted(event) || []
  return calls.length ? calls[calls.length - 1][0] : undefined
}

describe('DateInput', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows an ISO model value as dd/mm/yyyy', () => {
    const wrapper = mountInput({ modelValue: '2026-12-14' })
    expect(textInput(wrapper).element.value).toBe('14/12/2026')
  })

  it('uses a numeric keypad and a dd/mm/yyyy placeholder key', () => {
    const input = textInput(mountInput())
    expect(input.attributes('inputmode')).toBe('numeric')
    expect(input.attributes('type')).toBe('text')
    expect(input.attributes('placeholder')).toBe('dateInput.placeholder')
  })

  it('inserts slashes while typing digits', async () => {
    const wrapper = mountInput()
    const input = textInput(wrapper)
    await input.setValue('141')
    expect(input.element.value).toBe('14/1')
    await input.setValue('14122')
    expect(input.element.value).toBe('14/12/2')
  })

  it('emits ISO and change once the typed date is complete and real', async () => {
    const wrapper = mountInput()
    await textInput(wrapper).setValue('14122026')
    expect(textInput(wrapper).element.value).toBe('14/12/2026')
    expect(lastEmitted(wrapper)).toBe('2026-12-14')
    expect(lastEmitted(wrapper, 'change')).toBe('2026-12-14')
  })

  it('pads a single digit when the user types the slash', async () => {
    const wrapper = mountInput()
    await textInput(wrapper).setValue('1/2/2026')
    expect(textInput(wrapper).element.value).toBe('01/02/2026')
    expect(lastEmitted(wrapper)).toBe('2026-02-01')
  })

  it('accepts a pasted dd/mm/yyyy date', async () => {
    const wrapper = mountInput()
    await textInput(wrapper).setValue('14/12/2026')
    expect(lastEmitted(wrapper)).toBe('2026-12-14')
  })

  it('accepts a pasted ISO date and shows it as dd/mm/yyyy', async () => {
    const wrapper = mountInput()
    await textInput(wrapper).setValue('2026-12-14')
    expect(textInput(wrapper).element.value).toBe('14/12/2026')
    expect(lastEmitted(wrapper)).toBe('2026-12-14')
  })

  it('rejects an impossible date: error state and empty model', async () => {
    const wrapper = mountInput({ modelValue: '2026-01-01' })
    await textInput(wrapper).setValue('31/02/2026')
    expect(lastEmitted(wrapper)).toBe('')
    expect(wrapper.find('.date-input-wrap').classes()).toContain('has-error')
    expect(textInput(wrapper).attributes('aria-invalid')).toBe('true')
    expect(wrapper.find('.date-input-error').text()).toBe('dateInput.invalid')
  })

  it('accepts 29 February only in a leap year', async () => {
    const wrapper = mountInput()
    await textInput(wrapper).setValue('29/02/2028')
    expect(lastEmitted(wrapper)).toBe('2028-02-29')
    await textInput(wrapper).setValue('29/02/2027')
    expect(lastEmitted(wrapper)).toBe('')
  })

  it('shows incomplete text as an error only after leaving the field', async () => {
    const wrapper = mountInput()
    const input = textInput(wrapper)
    await input.setValue('14/1')
    expect(wrapper.find('.date-input-error').exists()).toBe(false)
    await input.trigger('blur')
    expect(wrapper.find('.date-input-error').text()).toBe('dateInput.invalid')
  })

  it('empties the model while an existing date is being retyped', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14' })
    await textInput(wrapper).setValue('14/12/20')
    expect(lastEmitted(wrapper)).toBe('')
  })

  it('rejects a date after max', async () => {
    const wrapper = mountInput({ max: '2026-12-15' })
    await textInput(wrapper).setValue('16/12/2026')
    expect(lastEmitted(wrapper)).toBeUndefined() // model was already ''
    expect(wrapper.find('.date-input-error').text()).toBe('dateInput.tooLate')
    await textInput(wrapper).setValue('15/12/2026')
    expect(lastEmitted(wrapper)).toBe('2026-12-15')
    expect(wrapper.find('.date-input-error').exists()).toBe(false)
  })

  it('rejects a date before min', async () => {
    const wrapper = mountInput({ min: '2026-01-01' })
    await textInput(wrapper).setValue('31/12/2025')
    expect(wrapper.find('.date-input-error').text()).toBe('dateInput.tooEarly')
  })

  it('passes min and max to the native picker', () => {
    const wrapper = mountInput({ min: '2026-01-01', max: '2026-12-15' })
    expect(nativeInput(wrapper).attributes('min')).toBe('2026-01-01')
    expect(nativeInput(wrapper).attributes('max')).toBe('2026-12-15')
  })

  it('disables the native picker with the field (on phones it takes the tap itself)', () => {
    const wrapper = mountInput({ disabled: true })
    expect(nativeInput(wrapper).attributes('disabled')).toBeDefined()
  })

  it('opens the native picker with showPicker()', async () => {
    const wrapper = mountInput()
    const el = nativeInput(wrapper).element as HTMLInputElement
    const showPicker = vi.fn()
    Object.defineProperty(el, 'showPicker', { value: showPicker, configurable: true })
    await wrapper.find('.date-input-btn').trigger('click')
    expect(showPicker).toHaveBeenCalledOnce()
  })

  it('focuses the text field when showPicker is missing or refused', async () => {
    const wrapper = mountInput()
    const el = nativeInput(wrapper).element as HTMLInputElement
    Object.defineProperty(el, 'showPicker', {
      value: () => {
        throw new Error('NotAllowedError')
      },
      configurable: true,
    })
    const focus = vi.spyOn(textInput(wrapper).element as HTMLInputElement, 'focus')
    await wrapper.find('.date-input-btn').trigger('click')
    expect(focus).toHaveBeenCalledOnce()
  })

  it('takes a date picked in the native calendar', async () => {
    const wrapper = mountInput()
    await nativeInput(wrapper).setValue('2026-03-05')
    expect(textInput(wrapper).element.value).toBe('05/03/2026')
    expect(lastEmitted(wrapper)).toBe('2026-03-05')
    expect(lastEmitted(wrapper, 'change')).toBe('2026-03-05')
  })

  it('clearing the text emits an empty value and change', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14' })
    await textInput(wrapper).setValue('')
    expect(lastEmitted(wrapper)).toBe('')
    expect(lastEmitted(wrapper, 'change')).toBe('')
    expect(wrapper.find('.date-input-error').exists()).toBe(false)
  })

  it('follows a new value from the parent', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14' })
    await wrapper.setProps({ modelValue: '2027-01-02' })
    expect(textInput(wrapper).element.value).toBe('02/01/2027')
    await wrapper.setProps({ modelValue: '' })
    expect(textInput(wrapper).element.value).toBe('')
  })

  it('passes id, required and disabled to the text field', () => {
    const wrapper = mountInput({ id: 'dob', required: true, disabled: true })
    const input = textInput(wrapper)
    expect(input.attributes('id')).toBe('dob')
    expect(input.attributes('required')).toBeDefined()
    expect(input.attributes('disabled')).toBeDefined()
    expect(wrapper.find('.date-input-btn').attributes('disabled')).toBeDefined()
  })

  it('puts class on the wrapper and other attributes on the text field', () => {
    const wrapper = mount(DateInput, {
      props: { modelValue: '' },
      attrs: { class: 'filter-date-input', 'aria-label': 'From' },
    })
    expect(wrapper.classes()).toContain('filter-date-input')
    expect(textInput(wrapper).attributes('aria-label')).toBe('From')
    expect(textInput(wrapper).classes()).not.toContain('filter-date-input')
  })

  it('does not emit change while a date is being retyped', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14' })
    await textInput(wrapper).setValue('14/12/20')
    expect(lastEmitted(wrapper)).toBe('')
    expect(wrapper.emitted('change')).toBeUndefined()
    await textInput(wrapper).setValue('14/12/2025')
    expect(lastEmitted(wrapper, 'change')).toBe('2025-12-14')
  })

  it('marks the text field invalid for the browser while the text is not a usable date', async () => {
    const wrapper = mountInput({ max: '2026-12-15' })
    const el = textInput(wrapper).element as HTMLInputElement
    expect(el.checkValidity()).toBe(true) // empty is fine unless required
    for (const bad of ['14/1', '31/02/2026', '16/12/2026']) {
      await textInput(wrapper).setValue(bad)
      expect(el.checkValidity()).toBe(false)
    }
    await textInput(wrapper).setValue('14/12/2026')
    expect(el.checkValidity()).toBe(true)
  })

  it('shows the error text when the browser blocks a submit', async () => {
    const wrapper = mountInput()
    await textInput(wrapper).setValue('14/1')
    expect(wrapper.find('.date-input-error').exists()).toBe(false)
    ;(textInput(wrapper).element as HTMLInputElement).checkValidity() // fires 'invalid'
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.date-input-error').text()).toBe('dateInput.invalid')
  })

  it('says a required field is empty once the user leaves it', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14', required: true })
    await textInput(wrapper).setValue('')
    await textInput(wrapper).trigger('blur')
    expect(wrapper.find('.date-input-error').text()).toBe('common.required')
  })

  it('emits change on blur after leaving a date half retyped', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14' })
    await textInput(wrapper).setValue('14/12/20')
    expect(wrapper.emitted('change')).toBeUndefined()
    await textInput(wrapper).trigger('blur')
    expect(wrapper.emitted('change')).toEqual([['']])
    await textInput(wrapper).trigger('blur')
    expect(wrapper.emitted('change')).toHaveLength(1)
  })

  it('keeps the caret in place when a digit is typed mid-date', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14' })
    const el = textInput(wrapper).element as HTMLInputElement
    el.value = '14/102/2026'
    el.setSelectionRange(5, 5)
    await textInput(wrapper).trigger('input')
    expect(el.value).toBe('14/10/2202') // later digits shift right, extra dropped
    expect(el.selectionStart).toBe(5)
  })

  it('links the error text to the field for screen readers', async () => {
    const wrapper = mountInput()
    await textInput(wrapper).setValue('31/02/2026')
    const errorId = wrapper.find('.date-input-error').attributes('id')
    expect(errorId).toBeTruthy()
    expect(textInput(wrapper).attributes('aria-describedby')).toBe(errorId)
  })

  it('never gives the hidden picker an out-of-range value', async () => {
    const wrapper = mountInput({ modelValue: '2026-12-14' })
    await wrapper.setProps({ max: '2026-12-01' })
    expect((nativeInput(wrapper).element as HTMLInputElement).value).toBe('')
  })

  it('sends a retyped date again even when the parent ignored the empty value', async () => {
    // MilkRecordingView-style parent: no v-model, keeps its prop when '' arrives
    const wrapper = mount(DateInput, { props: { modelValue: '2026-12-15' } })
    await textInput(wrapper).setValue('15/12/202')
    expect(lastEmitted(wrapper)).toBe('')
    await textInput(wrapper).setValue('15/12/2026')
    expect(lastEmitted(wrapper)).toBe('2026-12-15')
    expect(lastEmitted(wrapper, 'change')).toBe('2026-12-15')
  })

  it('does not re-pad or reshape a date when a digit is deleted mid-field', async () => {
    const wrapper = mountInput({ modelValue: '2026-05-12' })
    const el = textInput(wrapper).element as HTMLInputElement
    el.value = '1/05/2026' // deleted the "2" of "12"
    el.setSelectionRange(1, 1)
    el.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward' }))
    await wrapper.vm.$nextTick()
    expect(el.value).toBe('1/05/2026')

    el.value = '12/0/2026' // deleted the "5" of "05"
    el.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward' }))
    await wrapper.vm.$nextTick()
    expect(el.value).toBe('12/0/2026')
    expect(lastEmitted(wrapper)).toBe('')
  })
})
