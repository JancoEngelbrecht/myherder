const { farmClock, addDays } = require('../helpers/farmTime')

describe('farmClock (Africa/Johannesburg, UTC+2)', () => {
  it('00:30 SAST is still the previous day in UTC: the farm date is the new day', () => {
    const clock = farmClock(new Date('2026-12-15T22:30:00Z'))
    expect(clock.date).toBe('2026-12-16')
    expect(clock.time).toBe('00:30')
    expect(clock.minutes).toBe(30)
    expect(clock.secondsToMidnight).toBe(86400 - 30 * 60)
  })

  it('06:00 SAST has 18 hours to the farm midnight', () => {
    const clock = farmClock(new Date('2026-12-16T04:00:00Z'))
    expect(clock.time).toBe('06:00')
    expect(clock.secondsToMidnight).toBe(64800)
  })

  it('23:59:30 SAST has 30 seconds left', () => {
    expect(farmClock(new Date('2026-12-16T21:59:30Z')).secondsToMidnight).toBe(30)
  })

  it('numbers the weekday 1 (Monday) to 7 (Sunday)', () => {
    expect(farmClock(new Date('2026-12-14T10:00:00Z')).weekday).toBe(1)
    expect(farmClock(new Date('2026-12-20T10:00:00Z')).weekday).toBe(7)
  })
})

describe('addDays', () => {
  it('moves across month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
  })
})
