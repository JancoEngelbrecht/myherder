import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref, defineComponent, h } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import type { RegisterSWOptions } from 'vite-plugin-pwa/types'

// ── Mock vite-plugin-pwa's virtual module ───────────────────────────
const needRefresh = ref(false)
const updateServiceWorker = vi.fn(() => Promise.resolve())
let registerOptions: RegisterSWOptions | undefined

vi.mock('virtual:pwa-register/vue', () => ({
  useRegisterSW: (options?: RegisterSWOptions) => {
    registerOptions = options
    return { needRefresh, offlineReady: ref(false), updateServiceWorker }
  },
}))

import {
  useAppUpdate,
  pollForUpdates,
  keepSavingApp,
  onAppSaveStarted,
  onAppSaveError,
  UPDATE_CHECK_INTERVAL_MS,
  APPLY_RETRY_MS,
  SAVE_RETRY_MS,
} from '../composables/useAppUpdate'
import UpdateBanner from '../components/molecules/UpdateBanner.vue'
import { updateRequired } from '../services/syncManager'
import appRouter from '../router/index'

const Blank = defineComponent({ render: () => h('div') })

function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Blank },
      { path: '/animals', component: Blank },
      { path: '/milk', component: Blank, meta: { form: true } },
      { path: '/log/treatment', component: Blank, meta: { form: true } },
    ],
  })
}

async function mountWith(component: ReturnType<typeof defineComponent>, start = '/') {
  const router = makeRouter()
  router.push(start)
  await router.isReady()
  const wrapper = mount(component, {
    global: { plugins: [router] },
  })
  return { router, wrapper }
}

const Harness = defineComponent({
  setup() {
    useAppUpdate()
    return () => h('div')
  },
})

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
}

beforeEach(() => {
  needRefresh.value = false
  updateRequired.value = false
  updateServiceWorker.mockClear()
  registerOptions = undefined
  setHidden(false)
})

afterEach(() => {
  vi.useRealTimers()
})

// ── Auto-apply on navigation ────────────────────────────────────────

describe('useAppUpdate — applying on navigation', () => {
  it('applies a waiting update when moving to a non-form screen', async () => {
    const { router } = await mountWith(Harness, '/milk')
    needRefresh.value = true
    await router.push('/animals')
    expect(updateServiceWorker).toHaveBeenCalledTimes(1)
  })

  it('never applies when moving onto a form screen', async () => {
    const { router } = await mountWith(Harness, '/')
    needRefresh.value = true
    await router.push('/milk')
    await router.push('/log/treatment')
    expect(updateServiceWorker).not.toHaveBeenCalled()
  })

  it('does nothing on navigation when no update is waiting', async () => {
    const { router } = await mountWith(Harness, '/')
    await router.push('/animals')
    expect(updateServiceWorker).not.toHaveBeenCalled()
  })

  it('applies only once even across several navigations', async () => {
    const { router } = await mountWith(Harness, '/')
    needRefresh.value = true
    await router.push('/animals')
    await router.push('/')
    expect(updateServiceWorker).toHaveBeenCalledTimes(1)
  })

  it('ignores a navigation that was cancelled', async () => {
    const { router } = await mountWith(Harness, '/milk')
    router.beforeEach((to) => to.path !== '/animals')
    needRefresh.value = true
    await router.push('/animals')
    expect(updateServiceWorker).not.toHaveBeenCalled()
  })

  it('does not apply on a query-only change of the same screen', async () => {
    const { router } = await mountWith(Harness, '/animals')
    needRefresh.value = true
    await router.push('/animals?status=dry')
    expect(updateServiceWorker).not.toHaveBeenCalled()
  })

  it('allows another attempt if the first did not reload the page', async () => {
    vi.useFakeTimers()
    const { router } = await mountWith(Harness, '/')
    needRefresh.value = true
    await router.push('/animals')
    vi.advanceTimersByTime(APPLY_RETRY_MS)
    await router.push('/')
    expect(updateServiceWorker).toHaveBeenCalledTimes(2)
  })

  it('stops listening once unmounted', async () => {
    const { router, wrapper } = await mountWith(Harness, '/')
    wrapper.unmount()
    needRefresh.value = true
    await router.push('/animals')
    expect(updateServiceWorker).not.toHaveBeenCalled()
  })
})

// ── Banner ──────────────────────────────────────────────────────────

describe('UpdateBanner', () => {
  it('is hidden when no update is waiting', async () => {
    const { wrapper } = await mountWith(UpdateBanner, '/')
    expect(wrapper.find('.banner-update').exists()).toBe(false)
  })

  it('shows the Update button and applies the update on tap', async () => {
    const { wrapper } = await mountWith(UpdateBanner, '/')
    needRefresh.value = true
    await flushPromises()
    expect(wrapper.text()).toContain('sync.updateAvailable')
    await wrapper.find('.update-btn').trigger('click')
    expect(updateServiceWorker).toHaveBeenCalledTimes(1)
  })

  it('on a form screen, shows a notice without an Update button', async () => {
    const { wrapper } = await mountWith(UpdateBanner, '/milk')
    needRefresh.value = true
    await flushPromises()
    expect(wrapper.text()).toContain('sync.updateAfterForm')
    expect(wrapper.find('.update-btn').exists()).toBe(false)
  })
})

describe('UpdateBanner — too old to sync (Phase 35 slice 4)', () => {
  function fakeRegistration() {
    return { update: vi.fn(() => Promise.resolve()) } as unknown as ServiceWorkerRegistration & {
      update: ReturnType<typeof vi.fn>
    }
  }

  it('while the update downloads: explains, no button, and asks for the update once', async () => {
    const { wrapper } = await mountWith(UpdateBanner, '/')
    const reg = fakeRegistration()
    registerOptions?.onRegisteredSW?.('/sw.js', reg)
    updateRequired.value = true
    await flushPromises()
    expect(wrapper.text()).toContain('sync.updateRequired')
    expect(wrapper.text()).toContain('sync.updateDownloading')
    expect(wrapper.find('.update-btn').exists()).toBe(false)
    expect(reg.update).toHaveBeenCalledTimes(1)
  })

  it('downloaded, on a form screen: says to finish and leave the screen, no button', async () => {
    const { wrapper } = await mountWith(UpdateBanner, '/milk')
    updateRequired.value = true
    needRefresh.value = true
    await flushPromises()
    expect(wrapper.text()).toContain('sync.updateRequiredForm')
    expect(wrapper.find('.update-btn').exists()).toBe(false)
  })

  it('downloaded, other screen: explains and the Update button applies it', async () => {
    const { wrapper } = await mountWith(UpdateBanner, '/')
    updateRequired.value = true
    needRefresh.value = true
    await flushPromises()
    expect(wrapper.text()).toContain('sync.updateRequired')
    expect(wrapper.text()).not.toContain('sync.updateAvailable')
    await wrapper.find('.update-btn').trigger('click')
    expect(updateServiceWorker).toHaveBeenCalledTimes(1)
  })
})

// ── Update checks ───────────────────────────────────────────────────

describe('pollForUpdates', () => {
  function fakeRegistration() {
    return { update: vi.fn(() => Promise.resolve()) } as unknown as ServiceWorkerRegistration & {
      update: ReturnType<typeof vi.fn>
    }
  }

  it('checks every 60s while the tab is visible', () => {
    vi.useFakeTimers()
    const reg = fakeRegistration()
    const stop = pollForUpdates(reg)
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 2)
    expect(reg.update).toHaveBeenCalledTimes(2)
    stop()
  })

  it('pauses while hidden and checks at once when visible again', () => {
    vi.useFakeTimers()
    const reg = fakeRegistration()
    const stop = pollForUpdates(reg)

    setHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 3)
    expect(reg.update).not.toHaveBeenCalled()

    setHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(reg.update).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS)
    expect(reg.update).toHaveBeenCalledTimes(2)
    stop()
  })

  it('is started by useAppUpdate once the service worker registers', async () => {
    vi.useFakeTimers()
    await mountWith(Harness, '/')
    const reg = fakeRegistration()
    registerOptions?.onRegisteredSW?.('/sw.js', reg)
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS)
    expect(reg.update).toHaveBeenCalledTimes(1)
  })
})

// ── Saving the app until it is saved (Kirslee 2026-12-30) ───────────

describe('keepSavingApp', () => {
  type Reg = Partial<Record<'active' | 'installing' | 'waiting', object>> | undefined
  let current: Reg
  let register: ReturnType<typeof vi.fn>
  let online = true
  const realSW = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')

  beforeEach(() => {
    vi.useFakeTimers()
    current = undefined
    online = true
    register = vi.fn(async () => ({}))
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistration: vi.fn(async () => current), register },
    })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online })
  })

  afterEach(() => {
    if (realSW) Object.defineProperty(navigator, 'serviceWorker', realSW)
    else delete (navigator as unknown as Record<string, unknown>).serviceWorker
  })

  const tick = () => vi.advanceTimersByTimeAsync(SAVE_RETRY_MS)

  it('registers again every 30 s while no worker is saved', async () => {
    const stop = keepSavingApp()
    await tick()
    await tick()
    expect(register).toHaveBeenCalledTimes(2)
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' })
    stop()
  })

  it('leaves an attempt that is still installing or waiting alone', async () => {
    const stop = keepSavingApp()
    current = { installing: {} }
    await tick()
    current = { waiting: {} }
    await tick()
    expect(register).not.toHaveBeenCalled()
    stop()
  })

  it('stops for good once the app is saved', async () => {
    const stop = keepSavingApp()
    current = { active: {} }
    await tick()
    current = undefined
    await tick()
    expect(register).not.toHaveBeenCalled()
    stop()
  })

  it('waits while offline or hidden, and tries at once when back', async () => {
    const stop = keepSavingApp()
    online = false
    await tick()
    expect(register).not.toHaveBeenCalled()
    online = true
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(register).toHaveBeenCalledTimes(1)

    setHidden(true)
    await tick()
    expect(register).toHaveBeenCalledTimes(1)
    setHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(register).toHaveBeenCalledTimes(2)
    stop()
  })

  it('tells onAppSaveError listeners why registering failed', async () => {
    register.mockRejectedValueOnce(new DOMException('blocked', 'SecurityError'))
    register.mockRejectedValueOnce('no name')
    const reasons: string[] = []
    const unlisten = onAppSaveError((reason) => reasons.push(reason))
    const stop = keepSavingApp()
    await tick()
    await tick()
    await tick() // succeeds: no call
    expect(reasons).toEqual(['SecurityError', 'register'])
    unlisten()
    stop()
  })

  it('hands each registration to onAppSaveStarted listeners: the first and every retry', async () => {
    const seen: unknown[] = []
    const unlisten = onAppSaveStarted((reg) => seen.push(reg))
    const retryReg = { installing: {} }
    register.mockResolvedValueOnce(retryReg)
    const stop = keepSavingApp()
    await tick()
    await vi.advanceTimersByTimeAsync(0) // register() resolved
    expect(register).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([retryReg])
    await mountWith(Harness, '/')
    const firstReg = { installing: {}, update: vi.fn(async () => {}) }
    registerOptions?.onRegisteredSW?.('/sw.js', firstReg as never)
    expect(seen).toEqual([retryReg, firstReg])
    unlisten()
    stop()
  })

  it('passes a failed first registration (onRegisterError) to the same listeners', async () => {
    const reasons: string[] = []
    const unlisten = onAppSaveError((reason) => reasons.push(reason))
    await mountWith(Harness, '/')
    registerOptions?.onRegisterError?.(new TypeError('bad script'))
    expect(reasons).toEqual(['TypeError'])
    unlisten()
  })

  it('says so once a registration made here got the app saved', async () => {
    const onSaved = vi.fn()
    const stop = keepSavingApp(onSaved)
    await tick() // registers
    current = { active: {} }
    await tick()
    await tick()
    expect(onSaved).toHaveBeenCalledTimes(1)
    stop()
  })

  it('does not when the app was already saved without a retry', async () => {
    const onSaved = vi.fn()
    current = { active: {} }
    const stop = keepSavingApp(onSaved)
    await tick()
    expect(onSaved).not.toHaveBeenCalled()
    stop()
  })

  it('in a build: reloads once a retry saved the app, on leaving a screen, never onto a form', async () => {
    vi.stubEnv('PROD', true)
    const reload = vi.fn()
    const realLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...realLocation, reload },
    })
    try {
      const { router } = await mountWith(Harness, '/')
      await tick() // the retry registers
      current = { active: {} }
      await tick() // saved
      await router.push('/milk') // a form: not now
      expect(reload).not.toHaveBeenCalled()
      await router.push('/animals')
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
      vi.unstubAllEnvs()
    }
  })

  it('does nothing in a browser without service workers', () => {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker
    const stop = keepSavingApp()
    expect(typeof stop).toBe('function')
    stop()
  })
})

// ── Real route table ────────────────────────────────────────────────

describe('form routes', () => {
  it.each([
    '/animals/new',
    '/animals/abc/edit',
    '/log/treatment',
    '/log/issue',
    '/milk',
    '/breed/log',
    '/breed/edit/abc',
    '/settings',
    '/admin/medications',
    '/admin/issue-types',
    '/admin/users',
    '/admin/breed-types',
    '/admin/herd',
    '/issues/abc',
    '/super/farms/new',
    '/super/farms/abc',
    '/super/announcements',
    '/super/global/medications',
    '/super/global/issue-types',
    '/super/global/breed-types',
    '/super/farm-groups',
    '/super/global/push',
  ])('%s is marked as a form', (path) => {
    expect(appRouter.resolve(path).meta.form).toBe(true)
  })

  it.each(['/', '/animals', '/animals/abc', '/milk/history', '/breed', '/analytics'])(
    '%s is not a form',
    (path) => {
      expect(appRouter.resolve(path).meta.form).toBeFalsy()
    }
  )
})
