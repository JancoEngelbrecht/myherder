import { describe, it, expect } from 'vitest'
import { liveHerdCount } from '../utils/herdCount'

describe('liveHerdCount', () => {
  it('counts every status except sold and dead', () => {
    expect(
      liveHerdCount([
        { status: 'active', count: 100 },
        { status: 'pregnant', count: 20 },
        { status: 'dry', count: 10 },
        { status: 'sick', count: 3 },
        { status: 'sold', count: 300 },
        { status: 'dead', count: 499 },
      ])
    ).toBe(133)
  })

  it('is 0 when there are no rows', () => {
    expect(liveHerdCount([])).toBe(0)
    expect(liveHerdCount(undefined)).toBe(0)
  })
})
