// ── Breeding alerts on this phone ────────────────────────────────
// Browser permission + push subscription + registering it with the server.
// The service worker (public/sw-custom.js) shows the alerts.
import { ref } from 'vue'
import api from '../services/api'
import { useAuthStore } from '../stores/auth'
import db from '../db/indexedDB'

export type PushSupport = 'ok' | 'no-push-api' | 'ios-needs-home-screen' | 'blocked'

/** Who turned alerts on for this phone: only that user's login keeps it registered. */
const OWNER_KEY = 'myherder_push_user'

function isIos(): boolean {
  const ua = navigator.userAgent
  // iPadOS 13+ reports itself as a Mac with a touch screen
  return /iPhone|iPad|iPod/.test(ua) || (ua.includes('Macintosh') && navigator.maxTouchPoints > 1)
}

function isInstalledApp(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (navigator as any).standalone === true
  )
}

/** Can this phone get breeding alerts, and if not, why not (shown on the enable card). */
export function getPushSupport(): PushSupport {
  // iPhone browser tabs have no PushManager at all: say what to do, not "unsupported"
  if (isIos() && !isInstalledApp()) return 'ios-needs-home-screen'
  if (
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    !('Notification' in window)
  ) {
    return 'no-push-api'
  }
  if (Notification.permission === 'denied') return 'blocked'
  return 'ok'
}

function keyToBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url + '='.repeat((4 - (base64Url.length % 4)) % 4)
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
  const bytes = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

async function currentSubscription(): Promise<PushSubscription | null> {
  if (getPushSupport() === 'no-push-api' || getPushSupport() === 'ios-needs-home-screen')
    return null
  const registration = await navigator.serviceWorker.ready
  return registration.pushManager.getSubscription()
}

/** The service worker re-registers a replaced subscription only for this user. */
function rememberOwner(userId: string) {
  return db.syncMeta.put({ key: 'pushOwner', value: userId })
}

function registerWithServer(subscription: PushSubscription) {
  const json = subscription.toJSON()
  return api.post('/push/subscribe', { endpoint: json.endpoint, keys: json.keys })
}

/**
 * On app open: send this phone's subscription again if this user turned alerts
 * on here. The server refreshes last_seen_at, and a subscription the browser
 * replaced since (new endpoint) is healed without the user doing anything.
 */
export async function refreshPushSubscription(userId: string): Promise<void> {
  if (localStorage.getItem(OWNER_KEY) !== userId) return
  if (getPushSupport() !== 'ok' || Notification.permission !== 'granted') return
  const subscription = await currentSubscription()
  if (subscription) {
    await registerWithServer(subscription)
    await rememberOwner(userId).catch(() => {})
  }
}

export function usePushNotifications() {
  const authStore = useAuthStore()
  const support = ref<PushSupport>(getPushSupport())
  const subscribed = ref(false)
  const loading = ref(false)

  async function refresh() {
    support.value = getPushSupport()
    try {
      const subscription = await currentSubscription()
      subscribed.value =
        !!subscription && localStorage.getItem(OWNER_KEY) === String(authStore.user?.id)
    } catch {
      subscribed.value = false
    }
  }

  /** Ask permission, subscribe, register. Returns false when the user said no. */
  async function enable(): Promise<boolean> {
    if (support.value === 'no-push-api' || support.value === 'ios-needs-home-screen') return false
    loading.value = true
    try {
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') {
        support.value = getPushSupport()
        return false
      }
      const { data } = await api.get('/push/vapid-key')
      const registration = await navigator.serviceWorker.ready
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: keyToBytes(data.publicKey),
        }))
      await registerWithServer(subscription)
      localStorage.setItem(OWNER_KEY, String(authStore.user?.id))
      await rememberOwner(String(authStore.user?.id)).catch(() => {})
      subscribed.value = true
      return true
    } finally {
      loading.value = false
      support.value = getPushSupport()
    }
  }

  async function disable() {
    loading.value = true
    try {
      const subscription = await currentSubscription()
      if (subscription) {
        await api.post('/push/unsubscribe', { endpoint: subscription.endpoint })
        await subscription.unsubscribe()
      }
      localStorage.removeItem(OWNER_KEY)
      await db.syncMeta.delete('pushOwner').catch(() => {})
      subscribed.value = false
    } finally {
      loading.value = false
    }
  }

  /** One test alert to every phone this user enabled; counts per outcome. */
  async function sendTest(): Promise<{ sent: number; failed: number; gone: number }> {
    loading.value = true
    try {
      return (await api.post('/push/test')).data
    } finally {
      loading.value = false
    }
  }

  return { support, subscribed, loading, refresh, enable, disable, sendTest }
}
