// Breeding alerts follow the logged-in user (one phone = one user). On logout the
// phone stops getting that user's alerts; the browser subscription itself stays, so
// the next login can attach it again without a permission prompt.
// Kept apart from composables/usePushNotifications.ts so the auth store can use it
// without a circular import.
import api from './api'
import db from '../db/indexedDB'

/** Who this phone's alerts are registered for (per browser, not per login). */
export const PUSH_OWNER_KEY = 'myherder_push_user'

const RELEASE_TIMEOUT_MS = 3000

/** The browser's push subscription for this app, if any (never prompts). */
export async function browserSubscription(): Promise<PushSubscription | null> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null
  const registration = await navigator.serviceWorker.ready
  return registration.pushManager.getSubscription()
}

/** Forget locally who the phone is registered for (service worker + app). */
export async function forgetPushOwner(): Promise<void> {
  localStorage.removeItem(PUSH_OWNER_KEY)
  await db.syncMeta.delete('pushOwner').catch(() => {})
}

/**
 * Tell the server this phone no longer belongs to anyone (deletes the rows with
 * this endpoint, whoever owned them). Best effort: offline or any error is fine,
 * the next login re-attaches the phone anyway.
 */
export async function releasePhone(): Promise<void> {
  try {
    const subscription = await Promise.race([
      browserSubscription(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), RELEASE_TIMEOUT_MS)),
    ])
    if (subscription) {
      await Promise.race([
        api.post('/push/release', { endpoint: subscription.endpoint }),
        new Promise((resolve) => setTimeout(resolve, RELEASE_TIMEOUT_MS)),
      ])
    }
  } catch {
    // Offline or server error: skipped silently
  }
  await forgetPushOwner().catch(() => {})
}
