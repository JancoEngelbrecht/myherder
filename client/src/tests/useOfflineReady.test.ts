import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, h, nextTick, reactive, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createRouter, createMemoryHistory } from 'vue-router'

const { meta } = vi.hoisted(() => ({
  meta: { value: undefined as unknown, broken: false, name: 'myherder_db_f1' },
}))
vi.mock('../db/indexedDB', () => ({
  default: {
    get name() {
      return meta.name
    },
    syncMeta: {
      get: async () => {
        if (meta.broken) throw new Error('cannot read')
        return meta.value ? { value: meta.value } : undefined
      },
    },
  },
}))
vi.mock('../services/syncManager', async () => {
  const { ref } = await import('vue')
  return { lastSyncTime: ref(null) }
})
const auth = reactive<{ user: any; isSuperAdmin: boolean }>({ user: null, isSuperAdmin: false })
vi.mock('../stores/auth', () => ({ useAuthStore: () => auth }))
// Why saving the app failed: useAppUpdate tells listeners (registering threw, start or retry)
const { saveError } = vi.hoisted(() => ({
  saveError: { tell: (_reason: string) => {}, started: (_registration: unknown) => {} },
}))
vi.mock('../composables/useAppUpdate', () => ({
  onAppSaveError: (listener: (reason: string) => void) => {
    saveError.tell = listener
    return () => {}
  },
  // Saving started (first registration or a retry): the registration is handed over
  onAppSaveStarted: (listener: (registration: unknown) => void) => {
    saveError.started = listener
    return () => {}
  },
}))

import { lastSyncTime } from '../services/syncManager'
import { useToast } from '../composables/useToast'
import {
  checkOfflineReady,
  offlineParts,
  offlineReady,
  useOfflineReadyMessage,
} from '../composables/useOfflineReady'

const { toasts } = useToast()
const needRefresh = ref(false)
let registration: { active: object | null; waiting: object | null; installing?: FakeWorker | null }
let wrapper: ReturnType<typeof mount> | null = null
let who = 0

/** A service worker being installed: its state changes to 'activated' or 'redundant'. */
class FakeWorker extends EventTarget {
  state = 'installing'
  listeners = 0
  addEventListener(...args: Parameters<EventTarget['addEventListener']>) {
    this.listeners++
    super.addEventListener(...args)
  }
  become(state: string) {
    this.state = state
    this.dispatchEvent(new Event('statechange'))
  }
}

const Blank = defineComponent({ render: () => h('div') })
const Harness = defineComponent({
  setup() {
    useOfflineReadyMessage(needRefresh)
    return () => h('div')
  },
})

async function start(path = '/') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', component: Blank },
      { path: '/', component: Blank, meta: { requiresAuth: true } },
      { path: '/animals', component: Blank, meta: { requiresAuth: true } },
      { path: '/milk', component: Blank, meta: { requiresAuth: true, form: true } },
    ],
  })
  router.push(path)
  await router.isReady()
  wrapper = mount(Harness, { global: { plugins: [router] } })
  await flushPromises()
  return router
}

const messages = () => toasts.value.map((t: any) => t.message)
const READY = ['sync.offlineReadyToast']
function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}
/** The first download of the open farm finishes. */
async function finishDownload() {
  meta.value = '2026-12-20T06:00:00.000Z'
  lastSyncTime.value = `${Math.random()}` as any
  await flushPromises()
}

beforeEach(() => {
  toasts.value = []
  needRefresh.value = false
  localStorage.clear()
  setHidden(false)
  // A new worker per test: what was shown is also remembered in memory
  auth.user = { id: `u${++who}`, farm_id: 'f1' }
  auth.isSuperAdmin = false
  Object.assign(meta, { value: '2026-12-20T06:00:00.000Z', broken: false, name: 'myherder_db_f1' })
  registration = { active: {}, waiting: null }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      getRegistration: async () => registration,
      ready: new Promise(() => {}),
    }),
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined })
})

describe('ready to work without signal', () => {
  it('needs the farm’s data, not only the app', async () => {
    meta.value = undefined
    await start()
    expect(offlineReady.value).toBe(false)
    expect(messages()).toEqual([])
    await finishDownload()
    expect(offlineReady.value).toBe(true)
    expect(messages()).toEqual(READY)
  })

  it('needs the app, not only the farm’s data', async () => {
    registration.active = null
    await start()
    expect(offlineReady.value).toBe(false)
    expect(messages()).toEqual([])
    registration.active = {}
    navigator.serviceWorker.dispatchEvent(new Event('controllerchange'))
    await flushPromises()
    expect(offlineReady.value).toBe(true)
    expect(messages()).toEqual(READY)
  })

  it('is no when the storage cannot be read', async () => {
    meta.broken = true
    await start()
    expect(offlineReady.value).toBe(false)
  })

  it('is no without service worker support', async () => {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined })
    await start()
    expect(offlineReady.value).toBe(false)
  })

  it('is no while the database of the farm before is still open', async () => {
    await start()
    expect(offlineReady.value).toBe(true)
    auth.user = { id: auth.user.id, farm_id: 'f2' }
    await flushPromises()
    expect(offlineReady.value).toBe(false)
  })
})

describe('the message', () => {
  it('shows once: not on the next screens, not on the next visit', async () => {
    const router = await start()
    expect(messages()).toEqual(READY)
    toasts.value = []
    await router.push('/animals')
    await flushPromises()
    wrapper!.unmount()
    await start()
    expect(messages()).toEqual([])
    expect(offlineReady.value).toBe(true)
  })

  it('is remembered across logout, and shows for another worker and another farm', async () => {
    const first = auth.user
    await start()
    toasts.value = []
    auth.user = null
    await flushPromises()
    auth.user = { ...first }
    await flushPromises()
    expect(messages()).toEqual([])

    auth.user = { id: `${first.id}-other`, farm_id: 'f1' }
    await flushPromises()
    expect(messages()).toEqual(READY)
    toasts.value = []

    meta.name = 'myherder_db_f2'
    auth.user = { id: first.id, farm_id: 'f2' }
    await flushPromises()
    expect(messages()).toEqual(READY)
  })

  it('waits while the milk screen is open and shows after leaving it', async () => {
    const router = await start('/milk')
    expect(messages()).toEqual([])
    await router.push('/')
    await flushPromises()
    expect(messages()).toEqual(READY)
  })

  it('goes away when a form opens', async () => {
    const router = await start()
    expect(messages()).toEqual(READY)
    await router.push('/milk')
    await nextTick()
    expect(messages()).toEqual([])
  })

  it('waits on the login screen', async () => {
    await start('/login')
    expect(messages()).toEqual([])
  })

  it('never next to the Update banner, nor when one is about to show', async () => {
    needRefresh.value = true
    await start()
    expect(messages()).toEqual([])
    needRefresh.value = false
    registration.waiting = {}
    await flushPromises()
    expect(messages()).toEqual([])
  })

  it('waits while the app is in the background', async () => {
    setHidden(true)
    await start()
    expect(messages()).toEqual([])
    setHidden(false)
    await flushPromises()
    expect(messages()).toEqual(READY)
  })

  it('not for a super admin looking into a farm', async () => {
    auth.isSuperAdmin = true
    await start()
    expect(messages()).toEqual([])
    expect(offlineReady.value).toBe(true)
  })

  it('shows once also when the browser blocks localStorage', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const router = await start()
    toasts.value = []
    await router.push('/animals')
    await flushPromises()
    set.mockRestore()
    expect(messages()).toEqual([])
  })
})

describe('review 26.4', () => {
  it('the message goes when an update arrives after it showed', async () => {
    await start()
    expect(messages()).toEqual(READY)
    needRefresh.value = true
    await flushPromises()
    expect(messages()).toEqual([])
  })

  it('another worker never sees "ready" from the worker before, not even for a moment', async () => {
    await start()
    expect(offlineReady.value).toBe(true)
    meta.value = undefined
    auth.user = { id: 'someone-else', farm_id: 'f1' }
    await nextTick()
    expect(offlineReady.value).toBe(false)
  })
})

describe('what is missing (Phase 36.1)', () => {
  const parts = () => ({ ...offlineParts.value })
  async function check() {
    await checkOfflineReady()
    await flushPromises()
  }

  beforeEach(async () => {
    // A saved app clears a failure a test before left behind
    await check()
  })

  it('each app state, with and without the farm data', async () => {
    const cases: [typeof registration, string][] = [
      [{ active: {}, waiting: null }, 'saved'],
      [{ active: null, waiting: null, installing: new FakeWorker() }, 'saving'],
      [{ active: null, waiting: new FakeWorker() as never }, 'saving'],
      [{ active: null, waiting: null }, 'missing'],
    ]
    for (const farm of [true, false]) {
      meta.value = farm ? '2026-12-20T06:00:00.000Z' : undefined
      for (const [reg, app] of cases) {
        registration = reg
        await check()
        expect(parts()).toEqual({ app, farm, reason: null })
        expect(offlineReady.value).toBe(app === 'saved' && farm)
      }
    }
  })

  it('no service worker here: unsupported', async () => {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined })
    await check()
    expect(parts().app).toBe('unsupported')
    expect(offlineReady.value).toBe(false)
  })

  it('the browser throws on asking (blocked storage): unsupported, not missing', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        getRegistration: async () => {
          throw new DOMException('blocked', 'SecurityError')
        },
        ready: new Promise(() => {}),
      }),
    })
    await check()
    expect(parts().app).toBe('unsupported')
  })

  it('an update downloading or waiting next to the saved app: still saved', async () => {
    registration = { active: {}, waiting: {}, installing: new FakeWorker() }
    await check()
    expect(parts()).toEqual({ app: 'saved', farm: true, reason: null })
    expect(offlineReady.value).toBe(true)
  })

  it('an install that breaks off: failed with reason install; the next one that works: saved', async () => {
    const worker = new FakeWorker()
    registration = { active: null, waiting: null, installing: worker }
    await check()
    expect(parts().app).toBe('saving')

    // The browser drops the registration of a failed install
    registration = { active: null, waiting: null }
    worker.become('redundant')
    await flushPromises()
    expect(parts()).toEqual({ app: 'failed', farm: true, reason: 'install' })

    const retry = new FakeWorker()
    registration = { active: null, waiting: null, installing: retry }
    await check()
    expect(parts()).toEqual({ app: 'saving', farm: true, reason: null })
    registration = { active: {}, waiting: null }
    retry.become('activated')
    await flushPromises()
    expect(parts()).toEqual({ app: 'saved', farm: true, reason: null })

    // The failure is gone for good, not only hidden by "saved"
    registration = { active: null, waiting: null }
    await check()
    expect(parts().app).toBe('missing')
  })

  it('one listener per installing worker, however often it is checked', async () => {
    const worker = new FakeWorker()
    registration = { active: null, waiting: null, installing: worker }
    await check()
    await check()
    await check()
    expect(worker.listeners).toBe(1)
  })

  it('registering fails: failed with the error name; a retry that installs clears it', async () => {
    registration = { active: null, waiting: null }
    await check()
    saveError.tell('SecurityError')
    await flushPromises()
    expect(parts()).toEqual({ app: 'failed', farm: true, reason: 'SecurityError' })

    registration = { active: {}, waiting: null }
    await check()
    expect(parts()).toEqual({ app: 'saved', farm: true, reason: null })
    // Saved cleared the failure: without a worker later, it is missing, not failed
    registration = { active: null, waiting: null }
    await check()
    expect(parts().app).toBe('missing')
  })

  it('a retry that fails again: the newest reason', async () => {
    registration = { active: null, waiting: null }
    saveError.tell('TypeError')
    await flushPromises()
    expect(parts().reason).toBe('TypeError')
    saveError.tell('QuotaExceededError')
    await flushPromises()
    expect(parts()).toEqual({ app: 'failed', farm: true, reason: 'QuotaExceededError' })
  })

  // ── review 36.1 ──
  it('an install that breaks off with no check while it ran: still failed (install)', async () => {
    registration = { active: null, waiting: null }
    await check()
    expect(parts().app).toBe('missing')
    // A retry registers; no check runs before the install ends
    const worker = new FakeWorker()
    const reg = Object.assign(new EventTarget(), {
      active: null,
      waiting: null,
      installing: worker,
    })
    saveError.started(reg)
    registration = { active: null, waiting: null } // the browser drops the failed one
    worker.become('redundant')
    await flushPromises()
    expect(parts()).toEqual({ app: 'failed', farm: true, reason: 'install' })
  })

  it('a worker that was already redundant when handed over: failed (install)', async () => {
    registration = { active: null, waiting: null }
    const worker = new FakeWorker()
    worker.state = 'redundant'
    saveError.started(
      Object.assign(new EventTarget(), { active: null, waiting: null, installing: worker })
    )
    await flushPromises()
    expect(parts()).toEqual({ app: 'failed', farm: true, reason: 'install' })
  })

  it('a later install on the same registration (updatefound) is watched too', async () => {
    const reg = Object.assign(new EventTarget(), {
      active: null,
      waiting: null,
      installing: null as FakeWorker | null,
    })
    saveError.started(reg)
    const worker = new FakeWorker()
    reg.installing = worker
    reg.dispatchEvent(new Event('updatefound'))
    registration = { active: null, waiting: null }
    worker.become('redundant')
    await flushPromises()
    expect(parts().reason).toBe('install')
  })

  it('an installed (waiting) worker with none active that goes redundant: failed', async () => {
    const worker = new FakeWorker()
    worker.state = 'installed'
    registration = { active: null, waiting: worker as never }
    await check()
    expect(parts().app).toBe('saving')
    registration = { active: null, waiting: null }
    worker.become('redundant')
    await flushPromises()
    expect(parts()).toEqual({ app: 'failed', farm: true, reason: 'install' })
  })

  it('reading navigator.serviceWorker itself throws: unsupported, no rejection', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      get() {
        throw new DOMException('blocked', 'SecurityError')
      },
    })
    await expect(checkOfflineReady()).resolves.toBeUndefined()
    expect(parts().app).toBe('unsupported')
    // and the message composable still mounts
    await start()
    expect(offlineReady.value).toBe(false)
  })
})
