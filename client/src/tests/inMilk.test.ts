import { describe, it, expect } from 'vitest'
import { isInMilk, displayStatus } from '../utils/inMilk'

const cow = { sex: 'female', status: 'active', life_phase_override: 'cow' }

describe('isInMilk', () => {
  it('a calved cow that is active, pregnant or sick is in milk', () => {
    for (const status of ['active', 'pregnant', 'sick']) {
      expect(isInMilk({ ...cow, status })).toBe(true)
    }
  })

  it('dry, sold and dead cows are not', () => {
    for (const status of ['dry', 'sold', 'dead']) {
      expect(isInMilk({ ...cow, status })).toBe(false)
    }
  })

  it('an uncalved heifer of any age, a calf and a male are not', () => {
    expect(isInMilk({ sex: 'female', status: 'active', dob: '2018-01-01' })).toBe(false)
    expect(isInMilk({ sex: 'female', status: 'active', life_phase_override: 'calf' })).toBe(false)
    expect(isInMilk({ sex: 'male', status: 'active', life_phase_override: 'cow' })).toBe(false)
  })
})

describe('displayStatus', () => {
  it('active + in milk → Milking badge, no chip', () => {
    expect(displayStatus(cow, 'cow')).toEqual({
      labelKey: 'status.milking',
      badge: 'milking',
      milkChip: false,
    })
  })

  it('pregnant or sick + in milk → own status plus the chip', () => {
    expect(displayStatus({ ...cow, status: 'pregnant' }, 'cow')).toEqual({
      labelKey: 'status.pregnant',
      badge: 'pregnant',
      milkChip: true,
    })
    expect(displayStatus({ ...cow, status: 'sick' }, 'cow').milkChip).toBe(true)
  })

  it('a heifer, a bull and a dry cow keep the plain status', () => {
    expect(displayStatus({ sex: 'female', status: 'active' }, 'heifer').labelKey).toBe(
      'status.active'
    )
    expect(displayStatus({ sex: 'male', status: 'active' }, 'bull').labelKey).toBe('status.active')
    expect(displayStatus({ ...cow, status: 'dry' }, 'cow')).toEqual({
      labelKey: 'status.dry',
      badge: 'dry',
      milkChip: false,
    })
  })

  it('without milk recording nothing says Milking', () => {
    expect(displayStatus(cow, 'cow', false).labelKey).toBe('status.active')
    expect(displayStatus({ ...cow, status: 'pregnant' }, 'cow', false).milkChip).toBe(false)
  })

  it('an adult ewe in milk shows Milking too', () => {
    expect(displayStatus({ sex: 'female', status: 'active' }, 'ewe').labelKey).toBe(
      'status.milking'
    )
  })
})
