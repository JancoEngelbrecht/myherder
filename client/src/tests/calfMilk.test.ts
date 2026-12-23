// Phase 29: the calf milk rule (plans/usable-milk.md). Day 1 is the calving day.
import { describe, it, expect } from 'vitest'
import {
  CALF_MILK_DAYS,
  calfMilkDay,
  defaultMilkUse,
  latestBirthDay,
  isDiscardingUse,
} from '../utils/calfMilk'

describe('calfMilkDay', () => {
  it('the calving day is day 1 and day 5 is the last', () => {
    expect(CALF_MILK_DAYS).toBe(5)
    expect(calfMilkDay('2026-12-16', '2026-12-16')).toBe(1)
    expect(calfMilkDay('2026-12-16', '2026-12-18')).toBe(3)
    expect(calfMilkDay('2026-12-16', '2026-12-20')).toBe(5)
  })

  it('day 6, the day before and no calving are outside', () => {
    expect(calfMilkDay('2026-12-16', '2026-12-21')).toBeNull()
    expect(calfMilkDay('2026-12-16', '2026-12-15')).toBeNull()
    expect(calfMilkDay(null, '2026-12-16')).toBeNull()
    expect(calfMilkDay('', '2026-12-16')).toBeNull()
  })

  it('crosses a month and a year end', () => {
    expect(calfMilkDay('2026-11-29', '2026-12-03')).toBe(5)
    expect(calfMilkDay('2026-12-30', '2027-01-02')).toBe(4)
    expect(calfMilkDay('2028-02-27', '2028-03-01')).toBe(4) // leap year
  })

  it("uses the session's date: an older session inside the window counts", () => {
    expect(calfMilkDay('2026-12-10', '2026-12-12')).toBe(3)
    // a full timestamp is read as its date
    expect(calfMilkDay('2026-12-10T00:00:00.000Z', '2026-12-11')).toBe(2)
  })
})

describe('defaultMilkUse', () => {
  const base = { calvedOn: '2026-12-16', date: '2026-12-18', session: 'morning' }
  const m = (recording_date: string, session: string, milk_use: string | null) => ({
    recording_date,
    session,
    milk_use,
  })

  it('nothing chosen yet: Calf', () => {
    expect(defaultMilkUse({ ...base, history: [] })).toBe('calf')
  })

  it('remembers the newest choice before this milking', () => {
    const history = [m('2026-12-16', 'morning', 'calf'), m('2026-12-17', 'afternoon', 'used')]
    expect(defaultMilkUse({ ...base, history })).toBe('used')
  })

  it('later milkings (an older session being recorded) do not count', () => {
    const history = [m('2026-12-16', 'morning', 'calf'), m('2026-12-19', 'morning', 'used')]
    expect(defaultMilkUse({ ...base, history })).toBe('calf')
  })

  it('orders the sessions of one day: morning < late morning < afternoon < evening', () => {
    const history = [
      m('2026-12-18', 'morning', 'used'),
      m('2026-12-18', 'late_morning', 'calf'),
      m('2026-12-18', 'evening', 'used'),
    ]
    expect(defaultMilkUse({ ...base, session: 'afternoon', history })).toBe('calf')
    expect(defaultMilkUse({ ...base, session: 'late_morning', history })).toBe('used')
  })

  it('NULL milkings, withdrawal milk and milk before the calving never count', () => {
    const history = [
      m('2026-12-15', 'morning', 'used'),
      m('2026-12-17', 'morning', null),
      m('2026-12-17', 'afternoon', 'withdrawal'),
    ]
    expect(defaultMilkUse({ ...base, history })).toBe('calf')
  })
})

describe('latestBirthDay', () => {
  it('takes the farm day of the newest calving or lambing', () => {
    expect(
      latestBirthDay([
        { event_type: 'calving', event_date: '2026-06-01T08:00:00.000Z' },
        { event_type: 'lambing', event_date: '2026-12-15T22:30:00.000Z' }, // 00:30 on the 16th
        { event_type: 'heat_observed', event_date: '2026-12-20T08:00:00.000Z' },
      ])
    ).toBe('2026-12-16')
    expect(latestBirthDay([{ event_type: 'ai_insemination', event_date: '2026-12-01' }])).toBeNull()
  })
})

it('calf and withdrawal milk are discarded; used and normal milk are not', () => {
  expect(isDiscardingUse('calf')).toBe(true)
  expect(isDiscardingUse('withdrawal')).toBe(true)
  expect(isDiscardingUse('used')).toBe(false)
  expect(isDiscardingUse(null)).toBe(false)
})
