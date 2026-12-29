import { describe, it, expect } from 'vitest'
import { validatePattern, fillPattern, nextSeq, suggest } from '../utils/animalNumbering'

const ANGORA = {
  tag_pattern_female: '{YY}{SEQ:2}',
  name_pattern_female: '{YY}{SEQ:3}',
  tag_pattern_male: 'BUL-{YY}{SEQ:2}',
  name_pattern_male: 'BUL-{YY}{SEQ:3}',
}

describe('validatePattern', () => {
  it('accepts the ANGORA patterns and an empty one', () => {
    expect(validatePattern('{YY}{SEQ:2}', 'tag')).toBeNull()
    expect(validatePattern('BUL-{YY}{SEQ:3}', 'name')).toBeNull()
    expect(validatePattern('', 'tag')).toBeNull()
  })

  it('needs a number in a tag, not in a name', () => {
    expect(validatePattern('{YY}', 'tag')).toBe('seq_required')
    expect(validatePattern('Calf {YY}', 'name')).toBeNull()
  })

  it('refuses unknown blocks, stray braces, two numbers and long patterns', () => {
    expect(validatePattern('{XX}{SEQ:2}', 'tag')).toBe('unknown_block')
    expect(validatePattern('{SEQ:7}', 'tag')).toBe('unknown_block')
    expect(validatePattern('{YY}{SEQ:2', 'tag')).toBe('unknown_block')
    expect(validatePattern('{SEQ:1}{SEQ:2}', 'tag')).toBe('seq_once')
    expect(validatePattern('x'.repeat(51), 'name')).toBe('too_long')
  })
})

describe('fillPattern', () => {
  it('fills year and padded number', () => {
    expect(fillPattern('{YY}{SEQ:2}', 2026, 7)).toBe('2607')
    expect(fillPattern('BUL-{YY}{SEQ:3}', 2026, 7)).toBe('BUL-26007')
    expect(fillPattern('{YYYY}/{SEQ:1}', 2026, 12)).toBe('2026/12')
  })

  it('grows past the padding instead of cutting the number', () => {
    expect(fillPattern('{YY}{SEQ:2}', 2026, 100)).toBe('26100')
  })

  it('pads a year after 2000 to two digits', () => {
    expect(fillPattern('{YY}{SEQ:2}', 2005, 1)).toBe('0501')
  })
})

describe('nextSeq', () => {
  it('starts at 1', () => {
    expect(nextSeq('{YY}{SEQ:2}', 2026, [])).toBe(1)
  })

  it('takes the highest used + 1, gaps stay gaps', () => {
    expect(nextSeq('{YY}{SEQ:2}', 2026, ['2601', '2605', '2603'])).toBe(6)
  })

  it('ignores other years, other shapes and deleted tags', () => {
    const tags = ['2599', '2715', 'A123', '2609__del_1700000000000_abcd1234', '26-04']
    expect(nextSeq('{YY}{SEQ:2}', 2026, tags)).toBe(1)
  })

  it('counts on past 99', () => {
    expect(nextSeq('{YY}{SEQ:2}', 2026, ['2699', '26100'])).toBe(101)
  })

  it('ignores case and treats prefix characters literally', () => {
    expect(nextSeq('BUL-{YY}{SEQ:2}', 2026, ['bul-2604', 'BULx2609'])).toBe(5)
    expect(nextSeq('A.{SEQ:2}', 2026, ['AB07', 'A.03'])).toBe(4)
  })

  it('never restarts without a year block', () => {
    expect(nextSeq('ANG{SEQ:4}', 2027, ['ANG0041'])).toBe(42)
  })
})

describe('suggest', () => {
  it('gives the ANGORA tag and name for a heifer and a bull, each with its own count', () => {
    const tags = ['2601', '2602', 'BUL-2601']
    expect(suggest({ patterns: ANGORA, sex: 'female', dob: '2026-03-04', tags })).toEqual({
      tag: '2603',
      name: '26003',
    })
    expect(
      suggest({ patterns: ANGORA, sex: 'male', dob: '2026-03-04', tags: ['BUL-2601'] })
    ).toEqual({
      tag: 'BUL-2602',
      name: 'BUL-26002',
    })
  })

  it('uses the birth year', () => {
    expect(suggest({ patterns: ANGORA, sex: 'female', dob: '2025-12-31', tags: [] }).tag).toBe(
      '2501'
    )
  })

  it('suggests nothing without sex, date of birth or tag pattern', () => {
    const none = { tag: null, name: null }
    expect(suggest({ patterns: ANGORA, sex: '', dob: '2026-01-01', tags: [] })).toEqual(none)
    expect(suggest({ patterns: ANGORA, sex: 'female', dob: '', tags: [] })).toEqual(none)
    expect(suggest({ patterns: {}, sex: 'female', dob: '2026-01-01', tags: [] })).toEqual(none)
    expect(
      suggest({
        patterns: { tag_pattern_female: '{XX}' },
        sex: 'female',
        dob: '2026-01-01',
        tags: [],
      })
    ).toEqual(none)
  })

  it('leaves the name empty when only a tag pattern is set', () => {
    expect(
      suggest({
        patterns: { tag_pattern_female: '{YY}{SEQ:2}' },
        sex: 'female',
        dob: '2026-01-01',
        tags: [],
      })
    ).toEqual({ tag: '2601', name: null })
  })
})
