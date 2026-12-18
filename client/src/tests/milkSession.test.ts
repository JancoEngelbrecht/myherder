import { describe, it, expect } from 'vitest'
import { deriveSession } from '../utils/milkSession'

describe('deriveSession', () => {
  it('returns morning at midnight', () => {
    expect(deriveSession('00:00')).toBe('morning')
  })

  it('returns morning at 06:00', () => {
    expect(deriveSession('06:00')).toBe('morning')
  })

  it('returns morning at 08:59 (just before the late morning boundary)', () => {
    expect(deriveSession('08:59')).toBe('morning')
  })

  it.each(['09:00', '10:00', '11:59'])('returns late_morning at %s', (time) => {
    expect(deriveSession(time)).toBe('late_morning')
  })

  it('returns afternoon at 12:00 (boundary)', () => {
    expect(deriveSession('12:00')).toBe('afternoon')
  })

  it('returns afternoon at 17:59 (just before the evening boundary)', () => {
    expect(deriveSession('17:59')).toBe('afternoon')
  })

  it('returns evening at 18:00 (boundary)', () => {
    expect(deriveSession('18:00')).toBe('evening')
  })

  it('gives three milkings at 04:00, 10:00 and 15:00 a session each', () => {
    const sessions = ['04:00', '10:00', '15:00'].map(deriveSession)
    expect(sessions).toEqual(['morning', 'late_morning', 'afternoon'])
  })

  it('returns evening at 20:00', () => {
    expect(deriveSession('20:00')).toBe('evening')
  })

  it('returns evening at 23:59', () => {
    expect(deriveSession('23:59')).toBe('evening')
  })

  it('falls back to morning for empty string', () => {
    expect(deriveSession('')).toBe('morning')
  })

  it('falls back to morning for null', () => {
    expect(deriveSession(null)).toBe('morning')
  })

  it('falls back to morning for undefined', () => {
    expect(deriveSession(undefined)).toBe('morning')
  })

  it('falls back to morning for malformed input', () => {
    expect(deriveSession('not-a-time')).toBe('morning')
  })
})
