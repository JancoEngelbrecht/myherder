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
