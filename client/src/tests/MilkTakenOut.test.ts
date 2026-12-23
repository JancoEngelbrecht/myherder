// Phase 29 part B: the "Milk taken out" bar, list and form on the milk screen.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import MilkTakenOut from '../components/organisms/MilkTakenOut.vue'
import { useMilkTakenOutStore } from '../stores/milkTakenOut'
import { useAuthStore } from '../stores/auth'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

const DATE = '2026-12-23'
const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  recording_date: DATE,
  session: 'morning',
  litres: '5.00',
  reason: 'household',
  note: null,
  recorded_by: 'u1',
  recorded_by_name: 'Sipho',
  ...over,
})

let store: ReturnType<typeof useMilkTakenOutStore>

function mountBar(props: Record<string, unknown> = {}) {
  return mount(MilkTakenOut, {
    props: { date: DATE, session: 'morning', usable: 100, ...props },
    global: {
      stubs: {
        ConfirmDialog: { name: 'ConfirmDialog', template: '<div />', props: ['show', 'message'] },
      },
    },
  })
}

async function open(wrapper: any) {
  await wrapper.find('[data-taken-out-bar]').trigger('click')
}

beforeEach(() => {
  setActivePinia(createPinia())
  useAuthStore().user = { id: 'u1', full_name: 'Sipho', role: 'worker' } as any
  store = useMilkTakenOutStore()
  store.rows = []
  vi.spyOn(store, 'add').mockResolvedValue(undefined)
  vi.spyOn(store, 'update').mockResolvedValue(undefined)
  vi.spyOn(store, 'remove').mockResolvedValue(undefined)
})

describe('MilkTakenOut', () => {
  it('the bar says none, or the litres and how many', async () => {
    const wrapper = mountBar()
    expect(wrapper.find('[data-taken-out-bar]').text()).toBe('milkTakenOut.barNone')
    store.rows = [row(), row({ id: 'r2', litres: '2.50' })]
    await flushPromises()
    expect(wrapper.find('[data-taken-out-bar]').text()).toBe('milkTakenOut.bar')
    expect((wrapper.vm as any).total).toBe(7.5)
  })

  it("edit and delete only on the worker's own entries (an admin: all)", async () => {
    store.rows = [row(), row({ id: 'r2', recorded_by: 'u2', recorded_by_name: 'Milla' })]
    const wrapper = mountBar()
    await open(wrapper)
    const rows = wrapper.findAll('[data-taken-out-row]')
    expect(rows[0].find('[data-taken-out-edit]').exists()).toBe(true)
    expect(rows[1].find('[data-taken-out-edit]').exists()).toBe(false)
    expect(rows[1].find('[data-taken-out-delete]').exists()).toBe(false)

    useAuthStore().user = { id: 'admin', role: 'admin' } as any
    await flushPromises()
    expect(wrapper.findAll('[data-taken-out-delete]')).toHaveLength(2)
  })

  it('a form opened before the session reloads stays, but saves only once it may', async () => {
    const wrapper = mountBar()
    await open(wrapper)
    await wrapper.find('[data-taken-out-add]').trigger('click')
    await wrapper.find('[data-taken-out-litres]').setValue('4')
    await wrapper.setProps({ readonly: true })
    expect((wrapper.find('[data-taken-out-litres]').element as HTMLInputElement).value).toBe('4')
    expect(wrapper.find('[data-taken-out-save]').attributes('disabled')).toBeDefined()
    expect((wrapper.vm as any).hasUnsaved()).toBe(true)
    await wrapper.setProps({ readonly: false })
    expect(wrapper.find('[data-taken-out-save]').attributes('disabled')).toBeUndefined()
  })

  it('read-only (session not trusted): no add, no edit', async () => {
    store.rows = [row()]
    const wrapper = mountBar({ readonly: true })
    await open(wrapper)
    expect(wrapper.find('[data-taken-out-add]').exists()).toBe(false)
    expect(wrapper.find('[data-taken-out-edit]').exists()).toBe(false)
  })

  it('"Other" needs a note; litres must be more than 0', async () => {
    const wrapper = mountBar()
    await open(wrapper)
    await wrapper.find('[data-taken-out-add]').trigger('click')
    await wrapper.find('[data-taken-out-litres]').setValue('0')
    await wrapper.find('[data-reason="other"]').trigger('click')
    await wrapper.find('[data-taken-out-form]').trigger('submit')
    expect(wrapper.text()).toContain('milkTakenOut.litresInvalid')
    expect(wrapper.text()).toContain('milkTakenOut.noteRequired')
    expect(store.add).not.toHaveBeenCalled()

    await wrapper.find('[data-taken-out-litres]').setValue('3,5')
    await wrapper.find('[data-taken-out-note]').setValue('Cheese')
    await wrapper.find('[data-taken-out-form]').trigger('submit')
    await flushPromises()
    expect(store.add).toHaveBeenCalledWith(DATE, 'morning', {
      litres: 3.5,
      reason: 'other',
      note: 'Cheese',
    })
    expect(wrapper.find('[data-taken-out-form]').exists()).toBe(false)
  })

  it('saved to the session it was typed for, even after the screen moved on', async () => {
    const wrapper = mountBar()
    await open(wrapper)
    await wrapper.find('[data-taken-out-add]').trigger('click')
    await wrapper.find('[data-taken-out-litres]').setValue('4')
    await wrapper.setProps({ session: 'afternoon' })
    expect(wrapper.text()).toContain('milkTakenOut.forSession')
    await wrapper.find('[data-taken-out-form]').trigger('submit')
    await flushPromises()
    expect(store.add).toHaveBeenCalledWith(DATE, 'morning', expect.objectContaining({ litres: 4 }))
  })

  it('a half-typed form survives a sync refresh of the list', async () => {
    const wrapper = mountBar()
    await open(wrapper)
    await wrapper.find('[data-taken-out-add]').trigger('click')
    await wrapper.find('[data-taken-out-litres]').setValue('6')
    store.rows = [row({ id: 'from-sync', recorded_by: 'u2' })]
    await flushPromises()
    expect((wrapper.find('[data-taken-out-litres]').element as HTMLInputElement).value).toBe('6')
  })

  it('more taken out than the usable milk: a warning, and it still saves', async () => {
    store.rows = [row({ litres: '30.00' })]
    const wrapper = mountBar({ usable: 20 })
    await open(wrapper)
    expect(wrapper.find('[data-taken-out-warning]').exists()).toBe(true)
    await wrapper.find('[data-taken-out-add]').trigger('click')
    await wrapper.find('[data-taken-out-litres]').setValue('5')
    await wrapper.find('[data-taken-out-form]').trigger('submit')
    await flushPromises()
    expect(store.add).toHaveBeenCalled()
  })

  it('edit sends the changed fields; delete asks first', async () => {
    store.rows = [row()]
    const wrapper = mountBar()
    await open(wrapper)
    await wrapper.find('[data-taken-out-edit]').trigger('click')
    expect((wrapper.find('[data-taken-out-litres]').element as HTMLInputElement).value).toBe('5')
    await wrapper.find('[data-taken-out-litres]').setValue('8')
    await wrapper.find('[data-taken-out-form]').trigger('submit')
    await flushPromises()
    expect(store.update).toHaveBeenCalledWith('r1', {
      litres: 8,
      reason: 'household',
      note: '',
    })

    await wrapper.find('[data-taken-out-delete]').trigger('click')
    const dialog = wrapper.findComponent({ name: 'ConfirmDialog' }) as any
    expect(dialog.props('show')).toBe(true)
    expect(store.remove).not.toHaveBeenCalled()
    dialog.vm.$emit('confirm')
    await flushPromises()
    expect(store.remove).toHaveBeenCalledWith('r1')
  })
})
