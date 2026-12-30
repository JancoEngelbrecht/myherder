import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import BreedingEventCard from '../components/molecules/BreedingEventCard.vue'

const mockRouter = { push: vi.fn(), back: vi.fn() }
vi.mock('vue-router', () => ({
  useRouter: () => mockRouter,
}))

const MOCK_EVENT = {
  id: 'ev1',
  animal_id: 'c1',
  tag_number: 'TAG-001',
  animal_name: 'Bessie',
  event_type: 'ai_insemination',
  event_date: '2026-01-15',
  sire_name: 'Big Bull',
  expected_next_heat: null,
  expected_preg_check: '2026-02-19',
  expected_calving: null,
  notes: null,
}

describe('BreedingEventCard', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('renders event type badge and emoji', () => {
    const wrapper = mount(BreedingEventCard, {
      props: { event: MOCK_EVENT, showDelete: false },
    })

    // event_type ai_insemination maps to 'insem' category
    expect(wrapper.find('.event-avatar').exists()).toBe(true)
    // Badge with event type key
    expect(wrapper.find('.badge').text()).toContain('ai_insemination')
  })

  it('shows cow tag number and event date when showCow is true', () => {
    const wrapper = mount(BreedingEventCard, {
      props: { event: MOCK_EVENT, showCow: true, showDelete: false },
    })

    expect(wrapper.find('.event-title').text()).toContain('TAG-001')
    expect(wrapper.find('.event-date').text()).toBeTruthy()
  })

  it('emits edit event with the event id when edit button clicked', async () => {
    const wrapper = mount(BreedingEventCard, {
      props: { event: MOCK_EVENT, showCow: false, showDelete: true },
    })

    await wrapper.find('.btn-edit').trigger('click')

    const emitted = wrapper.emitted('edit')
    expect(emitted).toHaveLength(1)
    expect(emitted[0][0]).toBe('ev1')
  })

  it('emits delete event with the event id when delete button clicked', async () => {
    const wrapper = mount(BreedingEventCard, {
      props: { event: MOCK_EVENT, showCow: false, showDelete: true },
    })

    await wrapper.find('.btn-delete').trigger('click')

    const emitted = wrapper.emitted('delete')
    expect(emitted).toHaveLength(1)
    expect(emitted[0][0]).toBe('ev1')
  })

  it('navigates to animal detail page using animal_id when showCow is true and card is clicked', async () => {
    const wrapper = mount(BreedingEventCard, {
      props: { event: MOCK_EVENT, showCow: true, showDelete: false },
    })

    await wrapper.find('.breeding-event-card').trigger('click')

    expect(mockRouter.push).toHaveBeenCalledWith('/animals/c1')
  })

  it('shows dates day first (formatDate), event and expected dates alike', () => {
    const wrapper = mount(BreedingEventCard, {
      props: {
        event: { ...MOCK_EVENT, event_date: '2026-01-15T10:00:00.000Z' },
        showCow: true,
        showDelete: false,
      },
    })
    expect(wrapper.find('.event-date').text()).toMatch(/^15 \S+ 2026$/)
    expect(wrapper.text()).toMatch(/19 \S+ 2026/)
  })

  describe('linked calves', () => {
    const CALVING = {
      ...MOCK_EVENT,
      event_type: 'calving',
      sire_name: null,
      expected_preg_check: null,
    }

    it('shows no calf row when no calf is linked', () => {
      const wrapper = mount(BreedingEventCard, { props: { event: CALVING } })
      expect(wrapper.find('.linked-calves').exists()).toBe(false)
    })

    it('shows each linked calf tag with its sex mark', () => {
      const wrapper = mount(BreedingEventCard, {
        props: {
          event: CALVING,
          calves: [
            { id: 'k1', tag_number: '26017', sex: 'male' },
            { id: 'k2', tag_number: '26018', sex: 'female' },
          ],
        },
      })
      const chips = wrapper.findAll('.calf-chip')
      expect(chips).toHaveLength(2)
      expect(chips[0].text()).toContain('26017')
      expect(chips[0].text()).toContain('♂')
      expect(chips[1].text()).toContain('♀')
    })

    it('opens the calf, not the mother, when a calf tag is tapped', async () => {
      const wrapper = mount(BreedingEventCard, {
        props: {
          event: CALVING,
          showCow: true,
          calves: [{ id: 'k1', tag_number: '26017', sex: 'male' }],
        },
      })
      await wrapper.find('.calf-chip').trigger('click')
      expect(mockRouter.push).toHaveBeenCalledTimes(1)
      expect(mockRouter.push).toHaveBeenCalledWith('/animals/k1')
    })
  })
})
