// ── Animal numbering patterns (settings validation) ──────────────────
// Server copy of validatePattern() in client/src/utils/animalNumbering.ts,
// which also suggests the numbers on the device. server/tests/clientParity.test.ts
// keeps the two identical.

const PATTERN_KEYS = [
  'tag_pattern_female',
  'name_pattern_female',
  'tag_pattern_male',
  'name_pattern_male',
] as const

type PatternError = 'too_long' | 'unknown_block' | 'seq_required' | 'seq_once'

const MAX_LENGTH = 50
const BLOCK = /\{([^{}]*)\}/g
const SEQ_BLOCK = /^SEQ:([1-6])$/

/** null when the pattern is fine (an empty pattern means "off" and is fine too). */
function validatePattern(pattern: string, kind: 'tag' | 'name'): PatternError | null {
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

module.exports = { PATTERN_KEYS, validatePattern }
