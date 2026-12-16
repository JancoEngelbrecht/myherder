import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

vi.mock('../db/indexedDB', () => ({
  default: {
    syncMeta: {
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
  },
}))

import api from '../services/api'
import db from '../db/indexedDB'
import { useAuthStore } from '../stores/auth'
import {
  getPushSupport,
  followLoggedInUser,
  usePushNotifications,
} from '../composables/usePushNotifications'
import { releasePhone } from '../services/pushRelease'

const mockedApi = api as unknown as { get: any; post: any }

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'
const ANDROID = 'Mozilla/5.0 (Linux; Android 13; SM-A135F) AppleWebKit/537.36 Chrome/120 Mobile'

let subscription: any
let pushManager: any

function setBrowser({
  ua = ANDROID,
  standalone = false,
  pushApi = true,
  permission = 'default',
}: { ua?: string; standalone?: boolean; pushApi?: boolean; permission?: string } = {}) {
  vi.stubGlobal('navigator', {
    userAgent: ua,
    maxTouchPoints: 5,
    serviceWorker: { ready: Promise.resolve({ pushManager }) },
  })
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: standalone }))
  window.matchMedia = (globalThis as any).matchMedia
  if (pushApi) vi.stubGlobal('PushManager', function PushManager() {})
  else delete (window as any).PushManager
  vi.stubGlobal('Notification', {
    permission,
    requestPermission: vi.fn().mockResolvedValue('granted'),
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  subscription = {
    endpoint: 'https://push.example/abc',
    toJSON: () => ({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  }
  pushManager = {
    getSubscription: vi.fn().mockResolvedValue(null),
    subscribe: vi.fn().mockResolvedValue(subscription),
  }
  mockedApi.get.mockReset().mockResolvedValue({ data: { publicKey: 'BAQAAAAAAAA' } })
  mockedApi.post.mockReset().mockResolvedValue({ data: {} })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getPushSupport', () => {
  it('ok on Android with push and no blocked permission', () => {
    setBrowser()
    expect(getPushSupport()).toBe('ok')
  })

  it('blocked when the permission was denied', () => {
    setBrowser({ permission: 'denied' })
    expect(getPushSupport()).toBe('blocked')
  })

  it('no-push-api when the browser has no PushManager (e.g. no Google services)', () => {
    setBrowser({ pushApi: false })
    expect(getPushSupport()).toBe('no-push-api')
  })

  it('an iPhone browser tab must first be added to the Home Screen', () => {
    setBrowser({ ua: IPHONE, pushApi: false })
    expect(getPushSupport()).toBe('ios-needs-home-screen')
  })

  it('an iPhone Home Screen app with push is ok', () => {
    setBrowser({ ua: IPHONE, standalone: true })
    expect(getPushSupport()).toBe('ok')
  })
})

describe('usePushNotifications', () => {
  it('enable asks permission, subscribes, registers with the server and remembers the owner', async () => {
    setBrowser()
    useAuthStore().user = { id: 'user-1' }
    const push = usePushNotifications()
    expect(await push.enable()).toBe(true)
    expect(pushManager.subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ userVisibleOnly: true })
    )
    expect(mockedApi.post).toHaveBeenCalledWith('/push/subscribe', {
      endpoint: 'https://push.example/abc',
      keys: { p256dh: 'p', auth: 'a' },
    })
    expect(push.subscribed.value).toBe(true)
    expect(localStorage.getItem('myherder_push_user')).toBe('user-1')
    // the service worker re-registers a replaced subscription only for this user
    expect((db as any).syncMeta.put).toHaveBeenCalledWith({ key: 'pushOwner', value: 'user-1' })
  })

  it('enable stops when the user refuses the permission', async () => {
    setBrowser()
    ;(Notification.requestPermission as any).mockResolvedValue('denied')
    const push = usePushNotifications()
    expect(await push.enable()).toBe(false)
    expect(mockedApi.post).not.toHaveBeenCalled()
  })

  it('disable removes the server row and the browser subscription', async () => {
    setBrowser()
    pushManager.getSubscription.mockResolvedValue(subscription)
    localStorage.setItem('myherder_push_user', 'user-1')
    const push = usePushNotifications()
    await push.disable()
    expect(mockedApi.post).toHaveBeenCalledWith('/push/unsubscribe', {
      endpoint: 'https://push.example/abc',
    })
    expect(subscription.unsubscribe).toHaveBeenCalled()
    expect(localStorage.getItem('myherder_push_user')).toBeNull()
    expect((db as any).syncMeta.delete).toHaveBeenCalledWith('pushOwner')
  })

  it('refresh reports subscribed only for the user who enabled it', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    localStorage.setItem('myherder_push_user', 'user-1')
    useAuthStore().user = { id: 'user-2' }
    const push = usePushNotifications()
    await push.refresh()
    expect(push.subscribed.value).toBe(false)
  })
})

describe('followLoggedInUser (the phone follows whoever is logged in)', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  const released = () =>
    fetchMock.mock.calls.filter(([url]: [string]) => url === '/api/push/release')
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 })
    vi.stubGlobal('fetch', fetchMock)
    localStorage.setItem('auth_token', 'jwt-1')
    ;(db as any).syncMeta.put.mockClear()
  })

  it('registers the existing subscription for the new user, without any prompt', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    localStorage.setItem('myherder_push_user', 'user-1')
    await followLoggedInUser('user-2', true)
    expect(mockedApi.post).toHaveBeenCalledWith('/push/subscribe', expect.any(Object))
    expect(Notification.requestPermission).not.toHaveBeenCalled()
    expect(localStorage.getItem('myherder_push_user')).toBe('user-2')
    expect((db as any).syncMeta.put).toHaveBeenCalledWith({ key: 'pushOwner', value: 'user-2' })
  })

  it('a user who may not get alerts releases the phone instead', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    localStorage.setItem('myherder_push_user', 'user-1')
    await followLoggedInUser('user-2', false)
    expect(released()).toHaveLength(1)
    expect(JSON.parse(released()[0][1].body)).toEqual({ endpoint: 'https://push.example/abc' })
    expect(mockedApi.post).not.toHaveBeenCalledWith('/push/subscribe', expect.anything())
    expect(localStorage.getItem('myherder_push_user')).toBeNull()
  })

  it('releases the phone when the server says breeding is off for the farm (409)', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    mockedApi.post.mockImplementation((url: string) =>
      url === '/push/subscribe'
        ? Promise.reject({ response: { status: 409 } })
        : Promise.resolve({ data: {} })
    )
    await followLoggedInUser('user-2', true)
    expect(released()).toHaveLength(1)
  })

  it('does nothing when the permission is not granted or there is no subscription', async () => {
    setBrowser({ permission: 'default' })
    await followLoggedInUser('user-1', true)
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(null)
    await followLoggedInUser('user-1', true)
    expect(mockedApi.post).not.toHaveBeenCalled()
  })

  it('logged out while the subscribe was in flight: releases with the login it used, records nobody', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    let current: string | null = 'user-2:farm-1'
    mockedApi.post.mockImplementation(async () => {
      current = null // logout happens meanwhile
      localStorage.removeItem('auth_token')
      return { data: {} }
    })
    await followLoggedInUser('user-2', true, { key: 'user-2:farm-1', current: () => current })
    expect(localStorage.getItem('myherder_push_user')).toBeNull()
    expect((db as any).syncMeta.put).not.toHaveBeenCalled()
    expect(released()).toHaveLength(1)
    expect(released()[0][1].headers.Authorization).toBe('Bearer jwt-1')
  })

  it('switched to another user while in flight: records nothing for the old one', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    await followLoggedInUser('user-2', true, {
      key: 'user-2:farm-1',
      current: () => 'user-3:farm-2',
    })
    expect(localStorage.getItem('myherder_push_user')).toBeNull()
    expect(released()).toHaveLength(0)
  })

  it('logout releases the phone and forgets the owner (best effort)', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    localStorage.setItem('myherder_push_user', 'user-1')
    await releasePhone()
    expect(released()).toHaveLength(1)
    expect(released()[0][1].headers.Authorization).toBe('Bearer jwt-1')
    expect(localStorage.getItem('myherder_push_user')).toBeNull()
    // the browser subscription stays for the next login
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    // it goes through fetch, not the api client, so a 401 cannot trigger its redirect
    expect(mockedApi.post).not.toHaveBeenCalled()
  })

  it('logout offline, or without a login, sends nothing and still forgets the owner', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    localStorage.setItem('myherder_push_user', 'user-1')
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })
    await releasePhone()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(localStorage.getItem('myherder_push_user')).toBeNull()

    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
    localStorage.removeItem('auth_token')
    await releasePhone()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a hanging request or service worker cannot hold logout longer than the 3 s cap', async () => {
    vi.useFakeTimers()
    try {
      setBrowser({ permission: 'granted' })
      pushManager.getSubscription.mockResolvedValue(subscription)
      fetchMock.mockImplementation(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) =>
            init.signal.addEventListener('abort', () => reject(new Error('aborted')))
          )
      )
      const done = releasePhone()
      await vi.advanceTimersByTimeAsync(3100)
      await expect(done).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failing release (offline, 401) is silent', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    fetchMock.mockRejectedValue(new Error('offline'))
    await expect(releasePhone()).resolves.toBeUndefined()
  })
})
