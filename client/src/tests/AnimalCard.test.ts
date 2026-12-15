import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import AnimalCard from '../components/organisms/AnimalCard.vue'

const mockAnimal = {
  id: 'abc-123',
  tag_number: 'TAG-001',
  name: 'Bessie',
  breed: 'Holstein',
  sex: 'female',
  status: 'active',
  dob: '2021-03-15',
}

const stubs = { RouterLink: { template: '<a><slot /></a>' } }

describe('AnimalCard', () => {
  it('renders the tag number', () => {
    const wrapper = mount(AnimalCard, { props: { animal: mockAnimal }, global: { stubs } })
    expect(wrapper.text()).toContain('TAG-001')
  })

  it('renders the animal name', () => {
    const wrapper = mount(AnimalCard, { props: { animal: mockAnimal }, global: { stubs } })
    expect(wrapper.text()).toContain('Bessie')
  })

  it('omits the name element when animal has no name', () => {
    const wrapper = mount(AnimalCard, {
      props: { animal: { ...mockAnimal, name: null } },
      global: { stubs },
    })
    expect(wrapper.find('.animal-name').exists()).toBe(false)
  })

  it('shows the breed when provided', () => {
    const wrapper = mount(AnimalCard, { props: { animal: mockAnimal }, global: { stubs } })
    expect(wrapper.text()).toContain('Holstein')
  })

  it('applies sex-female class to avatar', () => {
    const wrapper = mount(AnimalCard, { props: { animal: mockAnimal }, global: { stubs } })
    expect(wrapper.find('.animal-avatar').classes()).toContain('sex-female')
  })

  describe('status badge (Melk)', () => {
    const badges = (animal) =>
      mount(AnimalCard, { props: { animal }, global: { stubs } })
        .findAll('.badge')
        .map((b) => b.text())

    it('shows Milking instead of Active for a calved cow', () => {
      const texts = badges({ ...mockAnimal, life_phase_override: 'cow' })
      expect(texts).toContain('status.milking')
      expect(texts).not.toContain('status.active')
    })

    it('shows Pregnant plus a Milking chip for a pregnant cow in milk', () => {
      const texts = badges({ ...mockAnimal, status: 'pregnant', life_phase_override: 'cow' })
      expect(texts).toEqual(expect.arrayContaining(['status.pregnant', 'status.milking']))
    })

    it('keeps Active for an uncalved heifer and for a bull', () => {
      expect(badges(mockAnimal)).toContain('status.active')
      expect(badges(mockAnimal)).not.toContain('status.milking')
      const bull = badges({ ...mockAnimal, sex: 'male' })
      expect(bull).toContain('status.active')
      expect(bull).not.toContain('status.milking')
    })

    it('a dry cow shows Dry, not Milking', () => {
      const texts = badges({ ...mockAnimal, status: 'dry', life_phase_override: 'cow' })
      expect(texts).toContain('status.dry')
      expect(texts).not.toContain('status.milking')
    })
  })
})
