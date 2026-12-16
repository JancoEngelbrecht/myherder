// The service worker's push handlers (public/sw-custom.js), run against a fake
// worker scope: an alert must always be shown, whatever the payload.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const source = readFileSync(resolve(__dirname, '../../public/sw-custom.js'), 'utf8')

type Listener = (event: any) => void

function loadWorker(overrides: Record<string, unknown> = {}) {
  const listeners: Record<string, Listener> = {}
  const showNotification = vi.fn().mockResolvedValue(undefined)
  const scope: any = {
    addEventListener: (type: string, fn: Listener) => (listeners[type] = fn),
    registration: { showNotification, pushManager: { subscribe: vi.fn() } },
    clients: { matchAll: vi.fn().mockResolvedValue([]), openWindow: vi.fn(), claim: vi.fn() },
    caches: { match: vi.fn().mockResolvedValue(undefined) },
    indexedDB: { databases: vi.fn().mockResolvedValue([]), open: vi.fn() },
    fetch: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  }
  scope.self = scope
  runInNewContext(source, scope)
  return { listeners, scope, showNotification }
}

/** Run a listener the way the browser does and wait for what it passed to waitUntil. */
async function dispatch(listener: Listener, event: Record<string, unknown>) {
  const waits: Promise<unknown>[] = []
  listener({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) })
  await Promise.all(waits)
}

/** A fake IndexedDB holding one stored login, as the worker reads it. */
function fakeIdb(
  names: string[] = [],
  { user = 'u1', owner = 'u1' }: { user?: string; owner?: string | null } = {}
) {
  const request = (result: unknown) => {
    const r: any = { result }
    setTimeout(() => r.onsuccess?.(), 0)
    return r
  }
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => ({
      objectStore: () => ({
        get: (key: string) =>
          request(
            key === 'pushOwner'
              ? owner
                ? { key, value: owner }
                : undefined
              : { token: 'jwt-token', user: { id: user } }
          ),
      }),
    }),
    close: vi.fn(),
  }
  return {
    databases: vi.fn().mockResolvedValue(names.map((name) => ({ name }))),
    open: () => request(db),
  }
}

const pushEvent = (payload: unknown) => ({
  data: { json: () => (typeof payload === 'function' ? payload() : payload) },
})

describe('service worker push handler', () => {
  let worker: ReturnType<typeof loadWorker>
  beforeEach(() => {
    worker = loadWorker()
  })

  it('shows the alert with a tag per type, and renotifies', async () => {
    await dispatch(
      worker.listeners.push,
      pushEvent({
        title: '3 heats due',
        body: 'A1, A2, A3',
        url: '/breed/notifications?type=heat',
        type: 'heat',
      })
    )
    expect(worker.showNotification).toHaveBeenCalledTimes(1)
    const [title, options] = worker.showNotification.mock.calls[0]
    expect(title).toBe('3 heats due')
    expect(options).toMatchObject({
      body: 'A1, A2, A3',
      tag: 'heat',
      renotify: true,
      data: { url: '/breed/notifications?type=heat' },
    })
  })

  it('still shows something for a malformed payload', async () => {
    await dispatch(
      worker.listeners.push,
      pushEvent(() => {
        throw new SyntaxError('not json')
      })
    )
    expect(worker.showNotification).toHaveBeenCalledTimes(1)
    expect(worker.showNotification.mock.calls[0][0]).toBe('MyHerder')
  })

  it('still shows something for an empty push or a non-object payload', async () => {
    await dispatch(worker.listeners.push, { data: null })
    await dispatch(worker.listeners.push, pushEvent('just text'))
    await dispatch(worker.listeners.push, pushEvent(null))
    expect(worker.showNotification).toHaveBeenCalledTimes(3)
  })

  it('reports the receipt when the payload has a delivery id and a login is stored', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true })
    const w = loadWorker({ fetch, indexedDB: fakeIdb() })
    await dispatch(
      w.listeners.push,
      pushEvent({ title: 't', type: 'heat', delivery_id: 'd-1', farm_id: 'farm-1' })
    )
    expect(w.showNotification).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith(
      '/api/push/shown',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer jwt-token' }),
        body: JSON.stringify({ delivery_id: 'd-1' }),
      })
    )
  })

  it('a failing receipt never breaks the alert', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('offline'))
    const w = loadWorker({ fetch })
    await dispatch(w.listeners.push, pushEvent({ title: 't', delivery_id: 'd-2' }))
    expect(w.showNotification).toHaveBeenCalledTimes(1)
  })
})

describe('service worker notification click', () => {
  it('opens the alert page when no window is open', async () => {
    const worker = loadWorker()
    const close = vi.fn()
    await dispatch(worker.listeners.notificationclick, {
      notification: { close, data: { url: '/breed/notifications?type=calving' } },
    })
    expect(close).toHaveBeenCalled()
    expect(worker.scope.clients.openWindow).toHaveBeenCalledWith(
      '/breed/notifications?type=calving'
    )
  })

  it('focuses an open window and asks the app to go there (never reloads it)', async () => {
    const win = {
      focus: vi.fn().mockResolvedValue(undefined),
      navigate: vi.fn().mockResolvedValue(undefined),
      postMessage: vi.fn(),
    }
    const worker = loadWorker({
      clients: { matchAll: vi.fn().mockResolvedValue([win]), openWindow: vi.fn(), claim: vi.fn() },
    })
    await dispatch(worker.listeners.notificationclick, {
      notification: { close: vi.fn(), data: { url: '/breed/notifications?type=heat' } },
    })
    expect(win.focus).toHaveBeenCalled()
    expect(win.navigate).not.toHaveBeenCalled()
    expect(win.postMessage).toHaveBeenCalledWith({
      type: 'NAVIGATE',
      url: '/breed/notifications?type=heat',
    })
    expect(worker.scope.clients.openWindow).not.toHaveBeenCalled()
  })
})

describe('service worker subscription change', () => {
  it('registers the replacement subscription with the server', async () => {
    const newSub = {
      toJSON: () => ({ endpoint: 'https://push.example/new', keys: { p256dh: 'p', auth: 'a' } }),
    }
    const subscribe = vi.fn().mockResolvedValue(newSub)
    const fetch = vi.fn().mockResolvedValue({ ok: true })
    const worker = loadWorker({
      fetch,
      registration: { showNotification: vi.fn(), pushManager: { subscribe } },
      indexedDB: fakeIdb(['myherder_db_farm-1']),
    })
    await dispatch(worker.listeners.pushsubscriptionchange, {
      oldSubscription: { options: { applicationServerKey: new Uint8Array([1, 2, 3]) } },
    })
    expect(subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }))
    expect(fetch).toHaveBeenCalledWith(
      '/api/push/subscribe',
      expect.objectContaining({
        body: JSON.stringify({
          endpoint: 'https://push.example/new',
          keys: { p256dh: 'p', auth: 'a' },
        }),
      })
    )
  })

  async function change(idb: unknown) {
    const subscribe = vi.fn().mockResolvedValue({
      toJSON: () => ({ endpoint: 'https://push.example/new', keys: { p256dh: 'p', auth: 'a' } }),
    })
    const fetch = vi.fn().mockResolvedValue({ ok: true })
    const worker = loadWorker({
      fetch,
      registration: { showNotification: vi.fn(), pushManager: { subscribe } },
      indexedDB: idb,
    })
    await dispatch(worker.listeners.pushsubscriptionchange, {
      oldSubscription: { options: { applicationServerKey: new Uint8Array([1]) } },
    })
    return { subscribe, fetch }
  }

  it('skips when the stored login is not the user who turned alerts on', async () => {
    const { subscribe, fetch } = await change(
      fakeIdb(['myherder_db_farm-1'], { user: 'u2', owner: 'u1' })
    )
    expect(subscribe).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('skips when nobody is recorded as the owner', async () => {
    const { fetch } = await change(fakeIdb(['myherder_db_farm-1'], { owner: null }))
    expect(fetch).not.toHaveBeenCalled()
  })
})
