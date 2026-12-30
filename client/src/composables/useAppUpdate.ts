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
      if (!reg || disposed) return
      registration = reg
      stopPolling = pollForUpdates(reg)
    },
  })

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
    applyUpdate()
  })

  onScopeDispose(() => {
    disposed = true
    removeAfterEach()
    stopPolling?.()
  })

  /** Ask for a new version now (the server refused this one as too old). */
  function checkNow() {
    registration?.update().catch(() => {})
  }

  return { needRefresh, onFormScreen, applyUpdate, checkNow }
}
