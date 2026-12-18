import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import db from '../db/indexedDB'
import { connection, enqueue, destroyListeners } from '../services/syncManager'
import { READ_TIMEOUT_MS, readLocalFirst, watchQueued } from '../services/offlineRead'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

const noAnswer = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })
const refused = () => Object.assign(new Error('forbidden'), { response: { status: 403 } })

beforeEach(async () => {
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

afterEach(() => destroyListeners())

describe('readLocalFirst', () => {
  it("shows the phone's data first, then the server's, asking with the short timeout", async () => {
    const applied: Array<[string, boolean]> = []
    const remote = vi.fn().mockResolvedValue('server')

    const outcome = await readLocalFirst({
      local: async () => 'phone',
      remote,
      apply: (value, { fromCache }) => {
        applied.push([value, fromCache])
      },
    })

    expect(applied).toEqual([
      ['phone', true],
      ['server', false],
    ])
    expect(remote).toHaveBeenCalledWith({ timeout: READ_TIMEOUT_MS })
    expect(outcome.source).toBe('server')
  })

  it('nothing usable on the phone: only the server answer is applied', async () => {
    const apply = vi.fn()
    await readLocalFirst({ local: async () => null, remote: async () => 'server', apply })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith('server', { fromCache: false })
  })

  it('a local read that fails does not stop the server read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const apply = vi.fn()
    const outcome = await readLocalFirst({
      local: async () => {
        throw new Error('idb')
      },
      remote: async () => 'server',
      apply,
    })
    expect(outcome.source).toBe('server')
    expect(apply).toHaveBeenCalledWith('server', { fromCache: false })
  })

  it('not online: no request when the phone had something', async () => {
    connection.value = 'weak'
    const remote = vi.fn()
    const outcome = await readLocalFirst({ local: async () => 'phone', remote, apply: vi.fn() })
    expect(remote).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ source: 'cache', skipped: true })
  })

  it('not online and nothing on the phone: asks only when the caller says so', async () => {
    connection.value = 'weak'
    const remote = vi.fn().mockResolvedValue('server')
    await readLocalFirst({ local: async () => null, remote, apply: vi.fn() })
    expect(remote).not.toHaveBeenCalled()

    await readLocalFirst({
      local: async () => null,
      remote,
      apply: vi.fn(),
      tryServerWithoutLocal: true,
    })
    expect(remote).toHaveBeenCalledTimes(1)
  })

  it('a tapped Retry (force) asks while weak', async () => {
    connection.value = 'weak'
    const remote = vi.fn().mockResolvedValue('server')
    const outcome = await readLocalFirst({
      local: async () => 'phone',
      remote,
      apply: vi.fn(),
      force: true,
    })
    expect(remote).toHaveBeenCalled()
    expect(outcome.source).toBe('server')
  })

  it("no answer keeps the phone's data and marks the connection weak", async () => {
    const outcome = await readLocalFirst({
      local: async () => 'phone',
      remote: async () => {
        throw noAnswer()
      },
      apply: vi.fn(),
    })
    expect(outcome).toMatchObject({ source: 'cache', noAnswer: true })
    expect(connection.value).toBe('weak')
  })

  it('a refusal is reported to the caller and is not a weak signal', async () => {
    const err = refused()
    const outcome = await readLocalFirst({
      local: async () => 'phone',
      remote: async () => {
        throw err
      },
      apply: vi.fn(),
    })
    expect(outcome).toMatchObject({ source: 'cache', noAnswer: false, error: err })
    expect(connection.value).toBe('online')
  })

  it('an answer for a read a newer call replaced is dropped', async () => {
    let latest = true
    const apply = vi.fn()
    const outcome = await readLocalFirst({
      isLatest: () => latest,
      local: async () => null,
      remote: async () => {
        latest = false
        return 'server'
      },
      apply,
    })
    expect(outcome.stale).toBe(true)
    expect(apply).not.toHaveBeenCalled()
  })

  it("an answer that arrives after the farm's database was closed (logout) is dropped", async () => {
    const apply = vi.fn()
    const outcome = await readLocalFirst({
      local: async () => null,
      remote: async () => {
        db.close()
        return 'server'
      },
      apply,
    })
    expect(outcome.stale).toBe(true)
    expect(apply).not.toHaveBeenCalled()
    await db.open()
  })
})

describe('watchQueued', () => {
  it('unions the unsent changes of the start and of the answer', async () => {
    await enqueue('animals', 'update', 'a1', { name: 'x' })
    const now = await watchQueued('animals')
    await db.syncQueue.clear() // pushed meanwhile
    await enqueue('animals', 'delete', 'a2', { id: 'a2' })
    await enqueue('milkRecords', 'update', 'm1', { litres: 1 })

    const seen = await now()
    expect([...seen.ids].sort()).toEqual(['a1', 'a2'])
    expect([...seen.deleted]).toEqual(['a2'])
  })
})
