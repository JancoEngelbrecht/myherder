import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import AnimalGroupPicker from '../components/organisms/AnimalGroupPicker.vue'
import { useAnimalsStore } from '../stores/animals'
import { useBreedTypesStore } from '../stores/breedTypes'
import { useFeatureFlagsStore } from '../stores/featureFlags'
import { useSpeciesStore } from '../stores/species'
import { useAuthStore } from '../stores/auth'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))
vi.mock('../services/syncManager', () => ({
  isOfflineError: vi.fn().mockReturnValue(false),
  hasPending: vi.fn().mockResolvedValue(false),
  enqueue: vi.fn(),
}))
vi.mock('../db/indexedDB', () => ({ default: {} }))

const monthsAgo = (m: number) =>
  new Date(Date.now() - m * 30.44 * 86400e3).toISOString().slice(0, 10)
const a = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  tag_number: id,
  status: 'active',
  sex: 'female',
  ...o,
})
const cow = { dob: monthsAgo(40), life_phase_override: 'cow' }

const herd = [
  a('c1', cow),
  a('c2', cow),
  a('c3', { ...cow, status: 'dry' }),
  a('c4', { ...cow, status: 'dry' }),
  a('c5', { ...cow, status: 'pregnant' }),
  a('h1', { dob: monthsAgo(20) }),
  a('yb', { sex: 'male', dob: monthsAgo(10) }),
  a('b1', { sex: 'male', dob: monthsAgo(40) }),
  a('gone', { ...cow, status: 'sold' }),
]

function mountPicker(animals: any[] = herd, props: { modelValue: string[] } = { modelValue: [] }) {
  const animalsStore = useAnimalsStore()
  animalsStore.animals = animals
  animalsStore.fullHerd = true
  animalsStore.fetchAll = vi.fn()
  const breedTypesStore = useBreedTypesStore()
  breedTypesStore.fetchActive = vi.fn()
  return mount(AnimalGroupPicker, { props })
}

const chip = (wrapper: any, label: string) =>
  wrapper.findAll('.chip').find((c: any) => c.text().startsWith(label))
const lastSelection = (wrapper: any) =>
  wrapper.emitted('update:modelValue').at(-1)[0].slice().sort()

describe('AnimalGroupPicker', () => {
  beforeEach(() => {
    useFeatureFlagsStore().flags.milkRecording = true
  })

  it('shows the cattle chips in two rows with counts', () => {
    const wrapper = mountPicker()
    const labels = wrapper.findAll('.chip').map((c) => c.text())
    expect(labels.slice(0, 5).map((l) => l.replace(/\s*\d+$/, ''))).toEqual([
      'animalGroup.phases.calf',
      'animalGroup.phases.heifer',
      'animalGroup.phases.cow',
      'animalGroup.phases.young_bull',
      'animalGroup.phases.bull',
    ])
    expect(chip(wrapper, 'animalGroup.phases.cow').find('.chip-count').text()).toBe('5')
    expect(wrapper.findAll('.chip')).toHaveLength(8)
  })

  it('lists animals that are not sold or dead', () => {
    const wrapper = mountPicker()
    expect(wrapper.find('[data-test="pick-gone"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="pick-c1"]').exists()).toBe(true)
  })

  it('Young bulls + Bulls selects both groups', async () => {
    const wrapper = mountPicker()
    await chip(wrapper, 'animalGroup.phases.young_bull').trigger('click')
    await chip(wrapper, 'animalGroup.phases.bull').trigger('click')
    expect(lastSelection(wrapper)).toEqual(['b1', 'yb'])
  })

  it('Cows + Droog selects only dry cows', async () => {
    const wrapper = mountPicker()
    await chip(wrapper, 'animalGroup.phases.cow').trigger('click')
    await chip(wrapper, 'animalGroup.status.dry').trigger('click')
    expect(lastSelection(wrapper)).toEqual(['c3', 'c4'])
  })

  it('a hand untick survives a chip change while the animal stays in the group', async () => {
    const wrapper = mountPicker()
    await chip(wrapper, 'animalGroup.phases.cow').trigger('click')
    await wrapper.find('[data-test="pick-c1"]').setValue(false)
    expect(lastSelection(wrapper)).toEqual(['c2', 'c3', 'c4', 'c5'])

    // Narrow to dry cows: c1 left the group, c3/c4 stay
    await chip(wrapper, 'animalGroup.status.dry').trigger('click')
    expect(lastSelection(wrapper)).toEqual(['c3', 'c4'])

    // Widen again: c1 was not in the group meanwhile, so it comes back
    await chip(wrapper, 'animalGroup.status.dry').trigger('click')
    expect(lastSelection(wrapper)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5'])
  })

  it('keeps a hand untick of an animal that stays in the group across chip changes', async () => {
    const wrapper = mountPicker()
    await chip(wrapper, 'animalGroup.phases.cow').trigger('click')
    await wrapper.find('[data-test="pick-c3"]').setValue(false)
    await chip(wrapper, 'animalGroup.status.dry').trigger('click') // c3, c4 still in group
    expect(lastSelection(wrapper)).toEqual(['c4'])
  })

  it('a hand tick of an animal outside the group is kept', async () => {
    const wrapper = mountPicker()
    await chip(wrapper, 'animalGroup.phases.bull').trigger('click')
    await wrapper.find('[data-test="pick-h1"]').setValue(true)
    expect(lastSelection(wrapper)).toEqual(['b1', 'h1'])
    await chip(wrapper, 'animalGroup.phases.calf').trigger('click')
    expect(lastSelection(wrapper)).toEqual(['b1', 'h1'])
  })

  it('search narrows the list; select all / none act on what is shown', async () => {
    const wrapper = mountPicker()
    await wrapper.find('input[type="search"]').setValue('c')
    await wrapper.find('[data-test="select-all"]').trigger('click')
    expect(lastSelection(wrapper)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5'])
    await wrapper.find('[data-test="select-none"]').trigger('click')
    expect(lastSelection(wrapper)).toEqual([])
  })

  it('Enter in the search box does not submit the surrounding form', async () => {
    const onSubmit = vi.fn()
    const Host = {
      components: { AnimalGroupPicker },
      data: () => ({ ids: [] as string[] }),
      template: '<form @submit.prevent="onSubmit"><AnimalGroupPicker v-model="ids" /></form>',
      methods: { onSubmit },
    }
    const animalsStore = useAnimalsStore()
    animalsStore.animals = herd
    animalsStore.fetchAll = vi.fn()
    useBreedTypesStore().fetchActive = vi.fn()
    const wrapper = mount(Host, { attachTo: document.body })
    const input = wrapper.find('input[type="search"]')
    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true })
    input.element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('starts from the given ids', () => {
    const wrapper = mountPicker(herd, { modelValue: ['yb'] })
    expect(lastSelection(wrapper)).toEqual(['yb'])
  })

  it('hides Melk and Droog when milk recording is off', () => {
    useFeatureFlagsStore().flags.milkRecording = false
    const wrapper = mountPicker()
    const labels = wrapper.findAll('.chip').map((c) => c.text())
    expect(labels.some((l) => l.startsWith('animalGroup.status.milk'))).toBe(false)
    expect(labels.some((l) => l.startsWith('animalGroup.status.dry'))).toBe(false)
    expect(labels.some((l) => l.startsWith('animalGroup.status.pregnant'))).toBe(true)
  })

  it('a sheep farm gets Lambs, Ewes and Rams, and ewes in milk are Melk', async () => {
    const sheepPhases = {
      female: [
        { code: 'lamb', maxMonths: 6 },
        { code: 'ewe', minMonths: 6 },
      ],
      male: [
        { code: 'lamb', maxMonths: 6 },
        { code: 'ram', minMonths: 6 },
      ],
    }
    useSpeciesStore().all = [{ id: 'sp1', code: 'sheep', config: { life_phases: sheepPhases } }]
    useAuthStore().user = { species_code: 'sheep' } as any
    const flock = [
      a('e1', { dob: monthsAgo(30), species_id: 'sp1' }),
      a('e2', { dob: monthsAgo(30), species_id: 'sp1', status: 'dry' }),
      a('r1', { sex: 'male', dob: monthsAgo(30), species_id: 'sp1' }),
    ]
    const wrapper = mountPicker(flock)
    const phaseChips = wrapper
      .findAll('.chip')
      .slice(0, 3)
      .map((c) => c.text().replace(/\s*\d+$/, ''))
    expect(phaseChips).toEqual([
      'animalGroup.phases.lamb',
      'animalGroup.phases.ewe',
      'animalGroup.phases.ram',
    ])
    await chip(wrapper, 'animalGroup.phases.ewe').trigger('click')
    await chip(wrapper, 'animalGroup.status.milk').trigger('click')
    expect(lastSelection(wrapper)).toEqual(['e1'])
  })

  it('never lists a leftover herd-list page as the whole herd', async () => {
    const wrapper = mountPicker([a('p1'), a('p2')])
    const animalsStore = useAnimalsStore()
    animalsStore.fullHerd = false
    animalsStore.loading = true
    await wrapper.vm.$nextTick()

    expect(wrapper.find('[data-test="pick-p1"]').exists()).toBe(false)
    expect(wrapper.find('.pick-empty').text()).toBe('common.loading')

    // The whole herd arrives (the phone's copy, then the server's)
    animalsStore.animals = herd
    animalsStore.fullHerd = true
    animalsStore.loading = false
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-test="pick-c1"]').exists()).toBe(true)
  })

  it("hand ticks survive the server's answer replacing the herd", async () => {
    const wrapper = mountPicker()
    await chip(wrapper, 'animalGroup.phases.cow').trigger('click')
    await wrapper.find('[data-test="pick-c1"]').setValue(false) // untick a group member
    await wrapper.find('[data-test="pick-h1"]').setValue(true) // tick an outsider

    useAnimalsStore().animals = herd.map((x) => ({ ...x })) // the server's copy of the same herd
    await wrapper.vm.$nextTick()

    expect(lastSelection(wrapper)).toEqual(['c2', 'c3', 'c4', 'c5', 'h1'])
  })
})
