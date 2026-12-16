// Breeding alerts follow the logged-in user (one phone = one user). On logout the
// phone stops getting that user's alerts; the browser subscription itself stays, so
// the next login can attach it again without a permission prompt.
// Kept apart from composables/usePushNotifications.ts so the auth store can use it
// without a circular import.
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
 * this endpoint, whoever owned them). Best effort: offline, no login or any error is
 * fine, the next login re-attaches the phone anyway. One overall 3 s cap covers
 * finding the subscription and the request together, so logout is never held up.
 * Uses fetch with the login's token, not the api client: a 401 here must not run the
 * api client's "session expired" redirect and database close in the middle of a logout.
 * @param token  the login to release with (default: the one stored now)
 */
export async function releasePhone(token: string | null = localStorage.getItem('auth_token')) {
  try {
    if (navigator.onLine !== false && token) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), RELEASE_TIMEOUT_MS)
      try {
        const subscription = await Promise.race([
          browserSubscription(),
          new Promise<null>((resolve) =>
            controller.signal.addEventListener('abort', () => resolve(null))
          ),
        ])
        if (subscription) {
          await fetch('/api/push/release', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ endpoint: subscription.endpoint }),
            signal: controller.signal,
          })
        }
      } finally {
        clearTimeout(timer)
      }
    }
  } catch {
    // Offline or server error: skipped silently
  }
  await forgetPushOwner().catch(() => {})
}
