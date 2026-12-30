// The service worker's background push (public/sw-custom.js) must store the server's
// answer the way syncManager.applyResult does when later changes of the record are
// still queued: the phone's newer values stay on top, a queued delete keeps the row gone.
import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import db from '../db/indexedDB'
import { rowAfterPush } from '../services/syncManager'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

const source = readFileSync(resolve(__dirname, '../../public/sw-custom.js'), 'utf8')

/** Run the worker's 'sync' event against the real (fake) IndexedDB, with fetch answering `results`. */
async function backgroundPush(results: unknown[], response?: object) {
  const listeners: Record<string, (e: any) => void> = {}
  const fetch = vi.fn().mockResolvedValue(response ?? { ok: true, json: async () => ({ results }) })
  const scope: any = {
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] = fn),
    registration: { showNotification: vi.fn(), pushManager: { subscribe: vi.fn() } },
    clients: { matchAll: vi.fn().mockResolvedValue([]), openWindow: vi.fn(), claim: vi.fn() },
    caches: { match: vi.fn().mockResolvedValue(undefined) },
    indexedDB: globalThis.indexedDB,
    fetch,
  }
  scope.self = scope
  runInNewContext(source, scope)
  const waits: Promise<unknown>[] = []
  listeners.sync({ tag: 'myherder-sync', waitUntil: (p: Promise<unknown>) => waits.push(p) })
  await Promise.all(waits)
  return fetch
}

const serverRow = {
  id: 'm-1',
  animal_id: 'c1',
  litres: 10,
  server_only: 'x',
  updated_at: '2026-12-18T06:00:00.000Z',
}
const queued = (autoId: number, action: string, data: object, extra: object = {}) => ({
  autoId,
  id: 'm-1',
  entityType: 'milkRecords',
  action,
  data,
  attempts: 0,
  createdAt: `2026-12-18T05:00:0${autoId}Z`,
  userId: 'u1',
  ...extra,
})

beforeEach(async () => {
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'deviceId', value: 'dev-1' })
  await db.auth.put({ key: 'session', token: 'jwt', user: { id: 'u1' } })
})

describe('service worker push: later queued changes of the record', () => {
  it("the phone's newer value stays on top of the server's row (server updated_at kept)", async () => {
    await db.milkRecords.put({ id: 'm-1', animal_id: 'c1', litres: 12, display: 'kept' })
    await db.syncQueue.bulkAdd([
      queued(1, 'create', { id: 'm-1', litres: 10 }, { sent: true }),
      queued(2, 'update', { litres: 12 }, { baseUpdatedAt: 'old' }),
    ])

    const fetch = await backgroundPush([
      { id: 'm-1', entityType: 'milkRecords', status: 'applied', serverData: serverRow },
    ])

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(await db.milkRecords.get('m-1')).toMatchObject({
      litres: 12,
      server_only: 'x',
      display: 'kept',
      updated_at: '2026-12-18T06:00:00.000Z',
    })
    // The later change stays queued, rebased on the server's version
    const left = await db.syncQueue.toArray()
    expect(left.map((e) => e.action)).toEqual(['update'])
    expect(left[0].baseUpdatedAt).toBe('2026-12-18T06:00:00.000Z')
  })

  it('a delete queued after it keeps the row gone', async () => {
    await db.syncQueue.bulkAdd([
      queued(1, 'create', { id: 'm-1', litres: 10 }, { sent: true }),
      queued(2, 'delete', { id: 'm-1' }),
    ])

    await backgroundPush([
      { id: 'm-1', entityType: 'milkRecords', status: 'applied', serverData: serverRow },
    ])

    expect(await db.milkRecords.get('m-1')).toBeUndefined()
  })

  it("the conflict branch keeps the phone's later change on top too", async () => {
    await db.milkRecords.put({ id: 'm-1', animal_id: 'c1', litres: 12 })
    await db.syncQueue.bulkAdd([
      queued(1, 'create', { id: 'm-1', litres: 11 }, { sent: true }),
      queued(2, 'update', { litres: 12 }, { baseUpdatedAt: 'old' }),
    ])

    await backgroundPush([
      { id: 'm-1', entityType: 'milkRecords', status: 'conflict', serverData: serverRow },
    ])

    expect(await db.milkRecords.get('m-1')).toMatchObject({ litres: 12, server_only: 'x' })
  })

  it("a clash that returns another worker's record stores that record as it is", async () => {
    await db.milkRecords.put({ id: 'm-1', animal_id: 'c1', litres: 13 })
    await db.syncQueue.bulkAdd([
      queued(1, 'create', { id: 'm-1', litres: 12 }, { sent: true }),
      queued(2, 'update', { litres: 13 }, { baseUpdatedAt: 'old' }),
    ])

    await backgroundPush([
      {
        id: 'm-1',
        entityType: 'milkRecords',
        status: 'conflict',
        serverData: { ...serverRow, id: 'm-other' },
      },
    ])

    expect(await db.milkRecords.get('m-other')).toMatchObject({ litres: 10 })
    expect(await db.milkRecords.get('m-1')).toBeUndefined()
  })

  it("a delete queued for my own record does not stop the other worker's record being stored", async () => {
    await db.syncQueue.bulkAdd([
      queued(1, 'create', { id: 'm-1', litres: 12 }, { sent: true }),
      queued(2, 'delete', { id: 'm-1' }),
    ])

    await backgroundPush([
      {
        id: 'm-1',
        entityType: 'milkRecords',
        status: 'conflict',
        serverData: { ...serverRow, id: 'm-other' },
      },
    ])

    expect(await db.milkRecords.get('m-other')).toMatchObject({ litres: 10 })
  })

  it('with nothing queued behind it the server row is merged as before', async () => {
    await db.milkRecords.put({ id: 'm-1', display: 'kept' })
    await db.syncQueue.add(queued(1, 'create', { id: 'm-1', litres: 10 }))

    await backgroundPush([
      { id: 'm-1', entityType: 'milkRecords', status: 'applied', serverData: serverRow },
    ])

    expect(await db.milkRecords.get('m-1')).toMatchObject({ litres: 10, display: 'kept' })
  })
})

describe('service worker rowAfterPush matches syncManager', () => {
  it('gives the same row for the same inputs', () => {
    const pick = (name: string) => {
      const match = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}\\n`))
      if (!match) throw new Error(`${name} not found in sw-custom.js`)
      return match[0]
    }
    const swRowAfterPush = Function(`${pick('rowAfterPush')}\nreturn rowAfterPush`)()
    const cases: Array<[any, any, any[]]> = [
      [
        { id: 'a', local: 1, litres: 1 },
        { id: 'a', litres: 2, updated_at: 'S' },
        [{ data: { litres: 3 } }, { data: { x: 1, litres: 4 } }],
      ],
      [undefined, { id: 'a', litres: 2 }, [{ data: { litres: 3 } }]],
      [{ id: 'a', updated_at: 'L' }, { id: 'a' }, [{ data: {} }]],
    ]
    for (const [local, server, later] of cases) {
      expect(swRowAfterPush(local, server, later)).toEqual(rowAfterPush(local, server, later))
    }
  })
})

describe('service worker push: same rules as the app (26.2b)', () => {
  it.each([
    ['a bare 503 page (restart)', 503, '<html></html>', true],
    ["the app's own error", 500, '{"error":"Internal server error"}', undefined],
  ])('%s: stays queued, no attempt counted', async (_name, status, body, sent) => {
    await db.syncQueue.add(queued(1, 'create', { id: 'm-1', litres: 10 }))
    await backgroundPush([], { ok: false, status, text: async () => body })
    const [entry] = await db.syncQueue.toArray()
    expect(entry.attempts).toBe(0)
    expect(entry.sent).toBe(sent)
    expect(entry.pushingSince).toBeUndefined()
  })

  it('edits behind a milking that clashed with another record are dropped', async () => {
    await db.syncQueue.bulkAdd([
      queued(1, 'create', { id: 'm-1', litres: 10 }, { sent: true }),
      queued(2, 'update', { litres: 14 }),
    ])
    await backgroundPush([
      {
        id: 'm-1',
        entityType: 'milkRecords',
        status: 'conflict',
        serverData: { ...serverRow, id: 'theirs', litres: 8 },
      },
    ])
    expect(await db.syncQueue.count()).toBe(0)
    expect((await db.syncConflicts.toArray())[0].data.litres).toBe(14)
    expect((await db.milkRecords.get('theirs')).litres).toBe(8)
  })
})

describe('service worker push: minimum app version (Phase 35 slice 4)', () => {
  const refused = {
    ok: false,
    status: 429,
    json: async () => ({ code: 'APP_UPDATE_REQUIRED', min_version: '2026-12-29.1442' }),
    text: async () => '{"code":"APP_UPDATE_REQUIRED"}',
  }

  it("sends the app's build stamp from syncMeta as X-App-Version", async () => {
    await db.syncMeta.put({ key: 'appVersion', value: '2026-12-29.1442-abc1234' })
    await db.syncQueue.add(queued(1, 'create', { id: 'm-1', litres: 10 }))
    const fetch = await backgroundPush([
      { id: 'm-1', entityType: 'milkRecords', status: 'applied', serverData: serverRow },
    ])
    expect(fetch.mock.calls[0][1].headers['X-App-Version']).toBe('2026-12-29.1442-abc1234')
  })

  it('sends no version header when none is stored', async () => {
    await db.syncQueue.add(queued(1, 'create', { id: 'm-1', litres: 10 }))
    const fetch = await backgroundPush([
      { id: 'm-1', entityType: 'milkRecords', status: 'applied', serverData: serverRow },
    ])
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('X-App-Version')
  })

  it('a refused push (429 APP_UPDATE_REQUIRED) leaves every entry exactly as it was', async () => {
    await db.syncQueue.bulkAdd([
      queued(1, 'create', { id: 'm-1', litres: 10 }),
      queued(2, 'create', { id: 'm-2', litres: 11 }, { id: 'm-2' }),
    ])
    const before = await db.syncQueue.toArray()
    await backgroundPush([], refused)
    expect(await db.syncQueue.toArray()).toEqual(before)
  })
})
