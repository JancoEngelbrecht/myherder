// ── Breeding alerts on this phone ────────────────────────────────
// Browser permission + push subscription + registering it with the server.
// The service worker (public/sw-custom.js) shows the alerts.
import { ref } from 'vue'
import api from '../services/api'
import { useAuthStore } from '../stores/auth'
import db from '../db/indexedDB'
import { PUSH_OWNER_KEY as OWNER_KEY, forgetPushOwner, releasePhone } from '../services/pushRelease'

export type PushSupport = 'ok' | 'no-push-api' | 'ios-needs-home-screen' | 'blocked'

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

// App open and the enable button can register the same phone at the same moment:
// share the request in flight instead of sending it twice for the same login.
const registering = new Map<string, Promise<unknown>>()

function registerWithServer(subscription: PushSubscription) {
  const json = subscription.toJSON()
  const key = `${localStorage.getItem('auth_token') ?? ''}|${json.endpoint}`
  const inFlight = registering.get(key)
  if (inFlight) return inFlight
  const request = api
    .post('/push/subscribe', { endpoint: json.endpoint, keys: json.keys })
    .finally(() => registering.delete(key))
  registering.set(key, request)
  return request
}

/**
 * Alerts follow whoever is logged in (one phone = one user). Called whenever the
 * session user or farm changes (login, PIN, restore, switch farm, enter/exit farm)
 * and on app open: when the browser already has a push subscription and permission
 * is granted, register it for the current user, or - when this user cannot get
 * breeding alerts (no permission, no farm, breeding switched off) - release it so
 * the previous user's alerts stop. No permission prompt is ever shown here.
 */
export async function followLoggedInUser(
  userId: string,
  mayGetAlerts: boolean,
  // The session this call started for, and a way to ask who is logged in now
  session?: { key: string; current: () => string | null }
): Promise<void> {
  const token = localStorage.getItem('auth_token')
  if (getPushSupport() !== 'ok' || Notification.permission !== 'granted') return
  const subscription = await currentSubscription()
  if (!subscription) return
  if (!mayGetAlerts) return releasePhone()
  try {
    await registerWithServer(subscription)
  } catch (err) {
    // 409 (breeding off) / 403 (no permission): this user gets no alerts here
    const status = (err as { response?: { status?: number } }).response?.status
    if (status === 409 || status === 403) return releasePhone()
    throw err
  }
  // Logged out or switched while the request was in flight: do not record this user
  if (session && session.current() !== session.key) {
    // Logged out: nobody is left to hold the phone, release it with the login it used.
    // Switched to someone else: their own follow decides (their call re-registers it).
    if (session.current() === null) await releasePhone(token)
    return
  }
  localStorage.setItem(OWNER_KEY, userId)
  await rememberOwner(userId).catch(() => {})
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
      await forgetPushOwner()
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
