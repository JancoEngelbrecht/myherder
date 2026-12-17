// The service worker (public/sw-custom.js) cannot import syncManager, so it
// copies a few constants. This keeps the copies equal.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { MAX_ATTEMPTS, IN_FLIGHT_STALE_MS } from '../services/syncManager'

const sw = readFileSync(resolve(__dirname, '../../public/sw-custom.js'), 'utf8')

function swConstant(name: string): number {
  const match = sw.match(new RegExp(`const ${name} = ([^/\\n]+)`))
  if (!match) throw new Error(`${name} not found in sw-custom.js`)
  return Function(`return (${match[1].trim()})`)()
}

describe('service worker constants match syncManager', () => {
  it('MAX_ATTEMPTS', () => {
    expect(swConstant('MAX_ATTEMPTS')).toBe(MAX_ATTEMPTS)
  })

  it('IN_FLIGHT_STALE_MS', () => {
    expect(swConstant('IN_FLIGHT_STALE_MS')).toBe(IN_FLIGHT_STALE_MS)
  })
})

describe('service worker push order matches syncManager', () => {
  /** The SW's own inOrderBatch (with its isInFlight and constants), run here. */
  function swInOrderBatch(entries: any[]) {
    const pick = (name: string) => {
      const match =
        sw.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}\\n`)) ||
        sw.match(new RegExp(`const ${name} = [\\s\\S]*?\\n\\n`))
      if (!match) throw new Error(`${name} not found in sw-custom.js`)
      return match[0]
    }
    const consts = ['MAX_BATCH', 'IN_FLIGHT_STALE_MS']
      .map((n) => `const ${n} = ${swConstant(n)}`)
      .join('\n')
    return Function(
      `${consts}\n${pick('isInFlight')}\n${pick('inOrderBatch')}\nreturn inOrderBatch`
    )()(entries)
  }
  const entry = (autoId: number, id: string, action = 'create', extra = {}) => ({
    autoId,
    id,
    entityType: 'milkRecords',
    action,
    ...extra,
  })

  it('stops before the second change of a record (it goes after the answer)', () => {
    const batch = swInOrderBatch([
      entry(1, 'a', 'create', { sent: true }),
      entry(2, 'a', 'delete'),
      entry(3, 'b'),
    ])
    expect(batch.map((e: any) => e.autoId)).toEqual([1])
  })

  it('stops at an entry another push is sending: nothing overtakes it', () => {
    const now = new Date().toISOString()
    const batch = swInOrderBatch([
      entry(1, 'b'),
      entry(2, 'a', 'create', { pushingSince: now }),
      entry(3, 'c'),
    ])
    expect(batch.map((e: any) => e.autoId)).toEqual([1])
  })

  it('marks entries sent when its push gets no answer', () => {
    expect(sw).toMatch(/noAnswer \? \{ \.\.\.base, sent: true \}/)
  })
})
