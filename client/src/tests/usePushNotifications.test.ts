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
  refreshPushSubscription,
  usePushNotifications,
} from '../composables/usePushNotifications'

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

describe('refreshPushSubscription (on app open)', () => {
  it('re-sends the current subscription for the user who enabled it', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    localStorage.setItem('myherder_push_user', 'user-1')
    await refreshPushSubscription('user-1')
    expect(mockedApi.post).toHaveBeenCalledWith('/push/subscribe', expect.any(Object))
  })

  it('does nothing for another user on a shared phone', async () => {
    setBrowser({ permission: 'granted' })
    pushManager.getSubscription.mockResolvedValue(subscription)
    localStorage.setItem('myherder_push_user', 'user-1')
    await refreshPushSubscription('user-2')
    expect(mockedApi.post).not.toHaveBeenCalled()
  })

  it('does nothing when the permission is not granted', async () => {
    setBrowser({ permission: 'default' })
    localStorage.setItem('myherder_push_user', 'user-1')
    await refreshPushSubscription('user-1')
    expect(mockedApi.post).not.toHaveBeenCalled()
  })
})
