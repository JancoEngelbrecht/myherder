import { onScopeDispose, ref, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { isLeavingFarm } from '../services/beforeLeaveFarm'
import { lastSyncTime } from '../services/syncManager'
import { farmIsOnDevice } from '../utils/phoneRead'
import { onAppSaveError, onAppSaveStarted } from './useAppUpdate'
import { useToast } from './useToast'

const SHOWN_KEY = 'offline_ready_shown'
const MESSAGE_MS = 8000

/**
 * Whether work without signal is possible here and now: the app itself is saved (the
 * service worker only becomes active once every file is stored) and the first download of
 * the open farm finished. Read from what is on the device, not from the plugin's
 * `offlineReady` event: that one fires once, before there is any data.
 */
export const offlineReady = ref(false)

/**
 * The app part: `saved` (a service worker is active; an update downloading or waiting next
 * to it still counts), `saving` (installing or waiting, none active yet), `failed` (none
 * active and the last attempt failed: `reason` says why), `missing` (no attempt seen yet),
 * `unsupported` (no service worker here, or the browser throws on asking: blocked storage).
 */
export type AppPart = 'saved' | 'saving' | 'failed' | 'missing' | 'unsupported'
export interface OfflineParts {
  app: AppPart
  /** The open farm's first download finished on this device. */
  farm: boolean
  /** With `failed`: the error's name (e.g. 'SecurityError'), or 'install' when the install broke off. */
  reason: string | null
}
/** What is missing for work without signal, for the sync panel (Phase 36.1). */
export const offlineParts = ref<OfflineParts>({ app: 'missing', farm: false, reason: null })

/** Why saving the app failed last; cleared once a worker is active. Newest outcome wins. */
const appSaveError = ref<string | null>(null)

function setAppSaveError(reason: string | null) {
  appSaveError.value = reason
  void checkOfflineReady()
}

// Registering failed, at start or on one of keepSavingApp's retries
onAppSaveError(setAppSaveError)

/**
 * The install of a first app save either ends `activated` or `redundant` (a file did not
 * get through, or a newer attempt replaced it). One listener per worker; every retry brings
 * its own worker. It ends with the worker, so nothing to clean up.
 */
const watchedWorkers = new WeakSet<ServiceWorker>()
function watchInstall(worker: ServiceWorker) {
  if (watchedWorkers.has(worker)) return
  watchedWorkers.add(worker)
  const judge = () => {
    if (worker.state === 'redundant') setAppSaveError('install')
    else if (worker.state === 'activated') setAppSaveError(null)
  }
  worker.addEventListener('statechange', judge)
  if (worker.state === 'redundant') judge() // already over before it was seen
}

/** The installing or installed (waiting) worker of a save with no active worker yet. */
function watchSave(registration: ServiceWorkerRegistration) {
  if (registration.active) return
  const worker = registration.installing ?? registration.waiting
  if (worker) watchInstall(worker)
}

// Watched from the moment saving starts, not only when a check happens to run during it
const watchedRegistrations = new WeakSet<ServiceWorkerRegistration>()
onAppSaveStarted((registration) => {
  watchSave(registration)
  if (!watchedRegistrations.has(registration)) {
    watchedRegistrations.add(registration)
    registration.addEventListener?.('updatefound', () => watchSave(registration))
  }
  void checkOfflineReady()
})

/** A new version waits: it reloads the page, and the Update banner shows or is about to. */
const updateWaiting = ref(false)

let checks = 0
let checkedFor = ''

export async function checkOfflineReady(): Promise<void> {
  const check = ++checks
  const user = useAuthStore().user
  const farmId = user?.farm_id
  // Another worker or farm: what was true for the one before says nothing
  const who = `${farmId}:${user?.id}`
  if (who !== checkedFor) {
    offlineReady.value = false
    offlineParts.value = { ...offlineParts.value, farm: false }
  }
  checkedFor = who
  if (!farmId) {
    offlineReady.value = false
    return
  }
  let worker: ServiceWorkerContainer | undefined
  try {
    worker = navigator.serviceWorker // blocked storage can throw on just reading it
  } catch {
    worker = undefined
  }
  let unsupported = !worker
  const [registration, farmSaved] = await Promise.all([
    Promise.resolve()
      .then(() => worker?.getRegistration())
      .catch(() => {
        unsupported = true
        return undefined
      }),
    farmIsOnDevice(farmId),
  ])
  if (check !== checks) return // a newer check knows better
  updateWaiting.value = !!registration?.waiting
  if (registration) watchSave(registration)
  let app: AppPart
  if (unsupported) app = 'unsupported'
  else if (registration?.active) app = 'saved'
  else if (registration?.installing || registration?.waiting) app = 'saving'
  else if (appSaveError.value) app = 'failed'
  else app = 'missing'
  if (app === 'saved') appSaveError.value = null
  offlineParts.value = {
    app,
    farm: farmSaved,
    reason: app === 'failed' ? appSaveError.value : null,
  }
  offlineReady.value = app === 'saved' && farmSaved
}

/** Also kept here: with blocked storage the message must still not come back every screen. */
const shownNow = new Set<string>()

function wasShown(who: string): boolean {
  if (shownNow.has(who)) return true
  try {
    return localStorage.getItem(`${SHOWN_KEY}:${who}`) !== null
  } catch {
    return false
  }
}

function markShown(who: string) {
  shownNow.add(who)
  try {
    localStorage.setItem(`${SHOWN_KEY}:${who}`, '1')
  } catch {
    // storage full or blocked: at worst it shows once more after a restart
  }
}

/**
 * Tells each worker once per farm that this device is ready to work without signal.
 * It never shows on a form (the milk screen is one), next to the Update banner, or while
 * the app is in the background: it waits for the next screen where nothing is in the way.
 *
 * Used once, by UpdateBanner (always mounted in App.vue).
 */
export function useOfflineReadyMessage(needRefresh: Ref<boolean>) {
  const { t } = useI18n()
  const route = useRoute()
  const auth = useAuthStore()
  const { show, dismiss } = useToast()
  let toastId: number | null = null
  let disposed = false

  const inTheWay = () =>
    !route.meta.requiresAuth ||
    !!route.meta.form ||
    needRefresh.value ||
    updateWaiting.value ||
    isLeavingFarm.value ||
    document.hidden

  async function update() {
    // Gone before the worker types: it would lie over the bottom of the form
    if (route.meta.form && toastId !== null) {
      dismiss(toastId)
      toastId = null
    }
    await checkOfflineReady()
    // An update arrived after it showed: the banner takes the place
    if (toastId !== null && (needRefresh.value || updateWaiting.value)) {
      dismiss(toastId)
      toastId = null
    }
    const user = auth.user
    if (disposed || !offlineReady.value || !user?.farm_id) return
    // A super admin only looks into the farm, on their own device
    if (auth.isSuperAdmin || inTheWay()) return
    const who = `${user.farm_id}:${user.id}`
    if (wasShown(who)) return
    markShown(who)
    toastId = show(t('sync.offlineReadyToast'), 'success', MESSAGE_MS)
  }

  watch(
    [
      () => `${auth.user?.farm_id}:${auth.user?.id}`,
      () => route.path,
      lastSyncTime,
      needRefresh,
      isLeavingFarm,
    ],
    update,
    { immediate: true }
  )

  let worker: ServiceWorkerContainer | undefined
  try {
    worker = navigator.serviceWorker
  } catch {
    worker = undefined // blocked storage: checks still run on screen changes and syncs
  }
  // `ready` waits for the first install; controllerchange: that worker (or a newer one) took over
  worker?.ready?.then(update).catch(() => {})
  worker?.addEventListener('controllerchange', update)
  document.addEventListener('visibilitychange', update)
  onScopeDispose(() => {
    disposed = true
    worker?.removeEventListener('controllerchange', update)
    document.removeEventListener('visibilitychange', update)
  })
}
