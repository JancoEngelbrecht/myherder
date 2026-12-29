// ── Animal numbering: suggested tag and name for a new animal ──────────
// Each farm sets a pattern per sex in Settings, e.g. `{YY}{SEQ:2}` → 2601 or
// `BUL-{YY}{SEQ:3}` → BUL-26001. The next number is the highest one already
// used for that sex, pattern and birth year, + 1. Pure: no Vue, no Dexie.
// validatePattern() has a server copy (server/helpers/animalNumbering.ts);
// server/tests/clientParity.test.ts keeps the two identical.

export const PATTERN_KEYS = [
  'tag_pattern_female',
  'name_pattern_female',
  'tag_pattern_male',
  'name_pattern_male',
] as const

export type PatternKey = (typeof PATTERN_KEYS)[number]
export type NumberPatterns = Partial<Record<PatternKey, string>>
export type PatternError = 'too_long' | 'unknown_block' | 'seq_required' | 'seq_once'

const MAX_LENGTH = 50
const BLOCK = /\{([^{}]*)\}/g
const SEQ_BLOCK = /^SEQ:([1-6])$/

/** null when the pattern is fine (an empty pattern means "off" and is fine too). */
export function validatePattern(pattern: string, kind: 'tag' | 'name'): PatternError | null {
  const p = String(pattern ?? '')
  if (!p) return null
  if (p.length > MAX_LENGTH) return 'too_long'
  let seqCount = 0
  let unknown = false
  const rest = p.replace(BLOCK, (_m, body: string) => {
    if (SEQ_BLOCK.test(body)) seqCount++
    else if (body !== 'YY' && body !== 'YYYY') unknown = true
    return ''
  })
  if (unknown || /[{}]/.test(rest)) return 'unknown_block'
  if (seqCount > 1) return 'seq_once'
  if (kind === 'tag' && seqCount === 0) return 'seq_required'
  return null
}

function yearParts(year: number) {
  return { YY: String(year % 100).padStart(2, '0'), YYYY: String(year) }
}

/** Fills the blocks: `{YY}{SEQ:2}` with 2026 and 7 → `2607`. */
export function fillPattern(pattern: string, year: number, seq: number): string {
  const y = yearParts(year)
  return String(pattern).replace(BLOCK, (m, body: string) => {
    if (body === 'YY') return y.YY
    if (body === 'YYYY') return y.YYYY
    const seqMatch = SEQ_BLOCK.exec(body)
    if (seqMatch) return String(seq).padStart(Number(seqMatch[1]), '0')
    return m
  })
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')

/** Tag pattern with the year filled in, as a matcher whose group 1 is the number. */
function tagMatcher(tagPattern: string, year: number): RegExp {
  const y = yearParts(year)
  let source = ''
  let last = 0
  for (const m of String(tagPattern).matchAll(BLOCK)) {
    source += escapeRegex(tagPattern.slice(last, m.index))
    const body = m[1]
    if (body === 'YY') source += y.YY
    else if (body === 'YYYY') source += y.YYYY
    else source += '(\\d+)'
    last = (m.index ?? 0) + m[0].length
  }
  source += escapeRegex(tagPattern.slice(last))
  return new RegExp(`^${source}$`, 'i')
}

/** Highest number already used for this tag pattern and year, + 1 (1 when none). */
export function nextSeq(tagPattern: string, year: number, existingTags: string[]): number {
  const matcher = tagMatcher(tagPattern, year)
  let highest = 0
  for (const tag of existingTags) {
    const m = matcher.exec(String(tag ?? '').trim())
    if (m) highest = Math.max(highest, Number(m[1]))
  }
  return highest + 1
}

export interface SuggestInput {
  patterns: NumberPatterns
  sex: string
  dob: string
  /** Tags of all the farm's animals, both sexes (not soft-deleted): a tag is unique farm-wide. */
  tags: string[]
}

/** Suggested tag and name, or nulls when there is nothing to suggest. */
export function suggest({ patterns, sex, dob, tags }: SuggestInput): {
  tag: string | null
  name: string | null
} {
  const none = { tag: null, name: null }
  if (sex !== 'female' && sex !== 'male') return none
  const year = Number(String(dob ?? '').slice(0, 4))
  if (!/^\d{4}/.test(String(dob ?? '')) || !year) return none
  const tagPattern = patterns[`tag_pattern_${sex}`] ?? ''
  if (!tagPattern || validatePattern(tagPattern, 'tag')) return none
  const seq = nextSeq(tagPattern, year, tags)
  const namePattern = patterns[`name_pattern_${sex}`] ?? ''
  const name =
    namePattern && !validatePattern(namePattern, 'name')
      ? fillPattern(namePattern, year, seq)
      : null
  return { tag: fillPattern(tagPattern, year, seq), name }
}
