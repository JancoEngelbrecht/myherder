import { describe, it, expect } from 'vitest'
import {
  formatDate,
  formatDateTime,
  toDisplayDate,
  parseDisplayDate,
  maskDisplayDate,
  toLocalDateTimeInput,
} from '../utils/format'

// Use noon UTC to avoid date-boundary issues across timezones
const SAMPLE_DATE = '2021-06-15T12:00:00Z'
const SAMPLE_DATE_OBJ = new Date(SAMPLE_DATE)

describe('formatDate', () => {
  it('returns em-dash for null', () => {
    expect(formatDate(null)).toBe('—')
  })

  it('returns em-dash for undefined', () => {
    expect(formatDate(undefined)).toBe('—')
  })

  it('returns em-dash for empty string', () => {
    expect(formatDate('')).toBe('—')
  })

  it('formats a valid ISO date string and includes the year', () => {
    const result = formatDate(SAMPLE_DATE)
    expect(result).not.toBe('—')
    expect(result).toContain('2021')
  })

  it('formats a Date object and includes the year', () => {
    const result = formatDate(SAMPLE_DATE_OBJ)
    expect(result).not.toBe('—')
    expect(result).toContain('2021')
  })

  it('returns a string (not the raw ISO value)', () => {
    const result = formatDate(SAMPLE_DATE)
    expect(result).not.toContain('T')
    expect(typeof result).toBe('string')
  })
})

describe('formatDateTime', () => {
  it('returns em-dash for null', () => {
    expect(formatDateTime(null)).toBe('—')
  })

  it('returns em-dash for undefined', () => {
    expect(formatDateTime(undefined)).toBe('—')
  })

  it('returns em-dash for empty string', () => {
    expect(formatDateTime('')).toBe('—')
  })

  it('formats a valid ISO datetime string and includes the year', () => {
    const result = formatDateTime(SAMPLE_DATE)
    expect(result).not.toBe('—')
    expect(result).toContain('2021')
  })

  it('formats a Date object and includes the year', () => {
    const result = formatDateTime(SAMPLE_DATE_OBJ)
    expect(result).not.toBe('—')
    expect(result).toContain('2021')
  })
})

describe('day-first display', () => {
  it('puts the day before the month', () => {
    const result = formatDate('2021-06-15T12:00:00Z')
    expect(result.indexOf('15')).toBeLessThan(result.indexOf('2021'))
    expect(result.startsWith('15')).toBe(true)
  })

  it('formatDateTime starts with the day too', () => {
    expect(formatDateTime('2021-06-15T12:00:00Z').startsWith('15')).toBe(true)
  })

  it('returns em-dash for an unparseable value', () => {
    expect(formatDate('not a date')).toBe('—')
    expect(formatDateTime('not a date')).toBe('—')
  })
})

describe('toDisplayDate', () => {
  it('turns ISO into dd/mm/yyyy', () => {
    expect(toDisplayDate('2026-12-14')).toBe('14/12/2026')
    expect(toDisplayDate('2026-01-05T08:00:00.000Z')).toBe('05/01/2026')
  })

  it('returns empty for empty or bad input', () => {
    expect(toDisplayDate('')).toBe('')
    expect(toDisplayDate(null)).toBe('')
    expect(toDisplayDate('2026-02-31')).toBe('')
    expect(toDisplayDate('14/12/2026')).toBe('')
  })
})

describe('parseDisplayDate', () => {
  it('parses dd/mm/yyyy and variants', () => {
    expect(parseDisplayDate('14/12/2026')).toBe('2026-12-14')
    expect(parseDisplayDate('1/2/2026')).toBe('2026-02-01')
    expect(parseDisplayDate('14-12-2026')).toBe('2026-12-14')
    expect(parseDisplayDate('14.12.2026')).toBe('2026-12-14')
    expect(parseDisplayDate(' 2026-12-14 ')).toBe('2026-12-14')
  })

  it('rejects impossible or incomplete dates', () => {
    expect(parseDisplayDate('31/02/2026')).toBeNull()
    expect(parseDisplayDate('29/02/2027')).toBeNull()
    expect(parseDisplayDate('00/01/2026')).toBeNull()
    expect(parseDisplayDate('01/13/2026')).toBeNull()
    expect(parseDisplayDate('14/12/26')).toBeNull()
    expect(parseDisplayDate('')).toBeNull()
  })

  it('accepts 29 February in a leap year', () => {
    expect(parseDisplayDate('29/02/2028')).toBe('2028-02-29')
  })
})

describe('maskDisplayDate', () => {
  it('adds slashes as parts start', () => {
    expect(maskDisplayDate('1')).toBe('1')
    expect(maskDisplayDate('14')).toBe('14')
    expect(maskDisplayDate('141')).toBe('14/1')
    expect(maskDisplayDate('14122026')).toBe('14/12/2026')
  })

  it('ignores extra digits and stray characters', () => {
    expect(maskDisplayDate('141220269')).toBe('14/12/2026')
    expect(maskDisplayDate('14a12')).toBe('14/12')
    expect(maskDisplayDate('14//12')).toBe('14/12')
  })

  it('pads a single digit when a separator is typed', () => {
    expect(maskDisplayDate('1/')).toBe('01/')
    expect(maskDisplayDate('1/2/2026')).toBe('01/02/2026')
  })

  it('lets a trailing slash be deleted', () => {
    expect(maskDisplayDate('14')).toBe('14')
  })

  describe('maskDisplayDate without padding (deletions)', () => {
    it('keeps single-digit parts as they are', () => {
      expect(maskDisplayDate('12/0/2026', { pad: false })).toBe('12/0/2026')
      expect(maskDisplayDate('1/05/2026', { pad: false })).toBe('1/05/2026')
    })
  })
})

describe('toLocalDateTimeInput', () => {
  it('gives local wall-clock time, not UTC', () => {
    const local = new Date(2026, 11, 15, 9, 5) // 15 Dec 2026 09:05 local
    expect(toLocalDateTimeInput(local.toISOString())).toBe('2026-12-15T09:05')
  })

  it('round-trips through new Date() unchanged', () => {
    const iso = new Date(2026, 0, 2, 23, 30).toISOString()
    expect(new Date(toLocalDateTimeInput(iso)).toISOString()).toBe(iso)
  })

  it('returns empty for empty or bad input', () => {
    expect(toLocalDateTimeInput(null)).toBe('')
    expect(toLocalDateTimeInput('nope')).toBe('')
  })
})
