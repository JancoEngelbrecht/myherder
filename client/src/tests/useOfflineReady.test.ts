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

import { lastSyncTime } from '../services/syncManager'
import { useToast } from '../composables/useToast'
import { offlineReady, useOfflineReadyMessage } from '../composables/useOfflineReady'

const { toasts } = useToast()
const needRefresh = ref(false)
let registration: { active: object | null; waiting: object | null }
let wrapper: ReturnType<typeof mount> | null = null
let who = 0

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
