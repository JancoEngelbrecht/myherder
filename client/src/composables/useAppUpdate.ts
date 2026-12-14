import { computed, onScopeDispose } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useRegisterSW } from 'virtual:pwa-register/vue'

/** How often to ask the server for a new version while the tab is visible. */
export const UPDATE_CHECK_INTERVAL_MS = 60 * 1000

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
 * Call once, from App.vue.
 */
export function useAppUpdate() {
  const route = useRoute()
  const router = useRouter()
  let stopPolling: (() => void) | null = null
  let disposed = false

  const { needRefresh, updateServiceWorker } = useRegisterSW({
    onRegisteredSW(_swUrl, registration) {
      if (registration && !disposed) stopPolling = pollForUpdates(registration)
    },
  })

  let applying = false
  function applyUpdate() {
    if (applying || !needRefresh.value) return
    applying = true
    updateServiceWorker(true).catch(() => {
      applying = false
    })
  }

  const onFormScreen = computed(() => !!route.meta.form)

  const removeAfterEach = router.afterEach((to, _from, failure) => {
    if (failure || to.meta.form) return
    applyUpdate()
  })

  onScopeDispose(() => {
    disposed = true
    removeAfterEach()
    stopPolling?.()
  })

  return { needRefresh, onFormScreen, applyUpdate }
}
