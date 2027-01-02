import { computed, onScopeDispose } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useRegisterSW } from 'virtual:pwa-register/vue'

/** How often to ask the server for a new version while the tab is visible. */
export const UPDATE_CHECK_INTERVAL_MS = 60 * 1000

/** If the update has not reloaded the page by then, allow another attempt. */
export const APPLY_RETRY_MS = 10 * 1000

/**
 * Checks for a new app version every minute, but only while the tab is visible,
 * and once right away when the tab comes back into view.
 */
export function pollForUpdates(registration: ServiceWorkerRegistration): () => void {
  let intervalId: ReturnType<typeof setInterval> | null = null
  const check = () => registration.update().catch(() => {})

  function start() {
    if (!intervalId) intervalId = setInterval(check, UPDATE_CHECK_INTERVAL_MS)
  }
  function stop() {
    if (intervalId) clearInterval(intervalId)
    intervalId = null
  }
  function onVisibilityChange() {
    if (document.hidden) {
      stop()
    } else {
      check()
      start()
    }
  }

  if (!document.hidden) start()
  document.addEventListener('visibilitychange', onVisibilityChange)
  return () => {
    stop()
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
}

/** While the app is not saved on this device, how often to start saving it again. */
export const SAVE_RETRY_MS = 30 * 1000

/** Where vite-plugin-pwa registers the service worker (vite.config.js: filename 'sw.js'). */
const SW_URL = `${import.meta.env.BASE_URL}sw.js`
const SW_SCOPE = import.meta.env.BASE_URL

type SaveErrorListener = (reason: string) => void
const saveErrorListeners = new Set<SaveErrorListener>()

/**
 * Hears why saving the app on this device failed: the browser refused or threw on
 * registering the service worker (at start or on a retry). `reason` is the error's
 * name, e.g. 'SecurityError', 'TypeError', 'QuotaExceededError', or 'register' when
 * it has none. Not called on success. Returns a function that stops listening.
 * For the sync panel (Phase 36.1).
 */
export function onAppSaveError(listener: SaveErrorListener): () => void {
  saveErrorListeners.add(listener)
  return () => saveErrorListeners.delete(listener)
}

function reportSaveError(error: unknown) {
  const name = error instanceof Error || error instanceof DOMException ? error.name : ''
  for (const listener of saveErrorListeners) listener(name || 'register')
}

type SaveStartListener = (registration: ServiceWorkerRegistration) => void
const saveStartListeners = new Set<SaveStartListener>()

/**
 * Hears each registration the moment saving the app starts: the first one (vite-plugin-pwa's
 * `onRegisteredSW`) and every one of keepSavingApp's retries. The sync panel watches its
 * installing worker from then on, so an install that breaks off between its own checks still
 * shows as failed (Phase 36.1 review). Returns a function that stops listening.
 */
export function onAppSaveStarted(listener: SaveStartListener): () => void {
  saveStartListeners.add(listener)
  return () => saveStartListeners.delete(listener)
}

function reportSaveStarted(registration: ServiceWorkerRegistration | undefined) {
  if (!registration) return
  for (const listener of saveStartListeners) {
    // A listener is only for showing: it must never stop another, nor count as a failed save
    try {
      listener(registration)
    } catch {
      // ignored
    }
  }
}

/**
 * Keeps trying to save the app on this device until it is saved (Kirslee,
 * 2026-12-30). When an install fails (one file not getting through on a weak
 * signal), the browser drops the registration, and `registration.update()` can no
 * longer start a new attempt: before this, only opening the app again did. So
 * every 30 s, and when the tab comes back into view or the signal returns, register
 * again if no worker is active, installing or waiting. Each attempt keeps the files
 * already saved (src/sw/saveAppFiles.ts). Stops once a worker is active.
 * `onSaved` runs when a registration made here got the app saved: the page still
 * holds the dropped one (vite-plugin-pwa's update banner and `pollForUpdates`), so
 * the caller must pick up the new one.
 */
export function keepSavingApp(onSaved?: () => void): () => void {
  if (!('serviceWorker' in navigator)) return () => {}
  let intervalId: ReturnType<typeof setInterval> | null = null
  let busy = false
  let registeredHere = false

  function stop() {
    if (intervalId) clearInterval(intervalId)
    intervalId = null
    document.removeEventListener('visibilitychange', attempt)
    window.removeEventListener('online', attempt)
  }

  async function attempt() {
    if (busy || document.hidden || !navigator.onLine) return
    busy = true
    try {
      const registration = await navigator.serviceWorker.getRegistration(SW_SCOPE)
      if (registration?.active) {
        stop()
        if (registeredHere) onSaved?.()
        return
      }
      if (registration?.installing || registration?.waiting) return
      reportSaveStarted(await navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE }))
      registeredHere = true
    } catch (error) {
      reportSaveError(error)
    } finally {
      busy = false
    }
  }

  intervalId = setInterval(attempt, SAVE_RETRY_MS)
  document.addEventListener('visibilitychange', attempt)
  window.addEventListener('online', attempt)
  return stop
}

/**
 * New-version handling (registerType: 'prompt').
 *
 * The new version downloads in the background and waits. It is applied when the
 * farmer taps Update, or by itself on the next move to a screen that is not a
 * form (route meta.form) — never while a form is open, so typed work is not lost.
 * Applying it makes the waiting service worker take over; vite-plugin-pwa then
 * reloads the page once.
 *
 * Used once, by UpdateBanner (always mounted in App.vue).
 */
export function useAppUpdate() {
  const route = useRoute()
  const router = useRouter()
  let stopPolling: (() => void) | null = null
  let registration: ServiceWorkerRegistration | null = null
  let disposed = false

  const { needRefresh, updateServiceWorker } = useRegisterSW({
    onRegisteredSW(_swUrl, reg) {
      reportSaveStarted(reg)
      if (!reg || disposed) return
      registration = reg
      stopPolling = pollForUpdates(reg)
    },
    onRegisterError: reportSaveError,
  })
  // Only a build has a service worker (none in `npm run dev` or the unit tests).
  // When a retry saved the app, reload once at the next safe moment (as for an
  // update: leaving a screen, never onto a form) so the plugin and the update
  // checks start on the registration that now exists.
  let reloadToPickUpSavedApp = false
  const stopSaving = import.meta.env.PROD
    ? keepSavingApp(() => {
        reloadToPickUpSavedApp = true
      })
    : null

  let applying = false
  function applyUpdate() {
    if (applying || !needRefresh.value) return
    applying = true
    // The plugin reloads once the new worker takes over. If no worker was
    // waiting (e.g. a newer deploy replaced it), nothing happens — so allow
    // another attempt instead of leaving Update dead until a manual reload.
    setTimeout(() => {
      applying = false
    }, APPLY_RETRY_MS)
    updateServiceWorker(true).catch(() => {
      applying = false
    })
  }

  const onFormScreen = computed(() => !!route.meta.form)

  const removeAfterEach = router.afterEach((to, from, failure) => {
    // Same screen with a new query/hash (filters, tabs) is not "moving on"
    if (failure || to.meta.form || to.path === from.path) return
    if (reloadToPickUpSavedApp) return window.location.reload()
    applyUpdate()
  })

  onScopeDispose(() => {
    disposed = true
    removeAfterEach()
    stopPolling?.()
    stopSaving?.()
  })

  /** Ask for a new version now (the server refused this one as too old). */
  function checkNow() {
    registration?.update().catch(() => {})
  }

  return { needRefresh, onFormScreen, applyUpdate, checkNow }
}
