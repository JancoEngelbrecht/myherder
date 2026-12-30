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
  UPDATE_CHECK_INTERVAL_MS,
  APPLY_RETRY_MS,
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
