import axios from 'axios'
import db, { closeDb, currentDbGeneration, ensureDeviceId } from '../db/indexedDB'
import { useToast } from '../composables/useToast'
import i18n from '../i18n/index'

const api = axios.create({
  baseURL: '/api',
  timeout: 15000,
})

// ── Phase 35: which app version and device this is ──────────────
// The server records them on every sync, so admins can see who runs an old build.

const APP_HEADERS = ['X-App-Version', 'X-Device-Id', 'X-App-Installed'] as const

/** The open farm database's deviceId, tagged with the database it came from. */
let deviceIdCache: { generation: number; id: string } | null = null
let deviceIdLoading: number | null = null

/**
 * The deviceId when it is already in memory for the current database, else null.
 * Never waits on IndexedDB: a missing id starts a load in the background and this
 * request goes out without it.
 */
function cachedDeviceId(): string | null {
  const generation = currentDbGeneration()
  if (deviceIdCache?.generation === generation) return deviceIdCache.id
  // A closed database (before login, after logout) is never opened from here
  if (deviceIdLoading !== generation && db.isOpen()) {
    deviceIdLoading = generation
    ensureDeviceId()
      .then((id) => {
        if (typeof id === 'string' && currentDbGeneration() === generation) {
          deviceIdCache = { generation, id }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (deviceIdLoading === generation) deviceIdLoading = null
      })
  }
  return null
}

function isInstalled(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (navigator as { standalone?: boolean }).standalone === true
  )
}

/** Adds the app headers. Any error drops them: the request itself always goes out. */
function addAppHeaders(headers: { [key: string]: any }) {
  try {
    headers['X-App-Version'] = __APP_VERSION__
    const deviceId = cachedDeviceId()
    if (deviceId) headers['X-Device-Id'] = deviceId
    headers['X-App-Installed'] = isInstalled() ? '1' : '0'
  } catch {
    try {
      for (const name of APP_HEADERS) delete headers[name]
    } catch {
      /* the request goes out as it is */
    }
  }
}

/** Tests only: forget the cached deviceId. */
export function resetDeviceIdCache() {
  deviceIdCache = null
  deviceIdLoading = null
}

// Request interceptor: inject token, then the app headers
api.interceptors.request.use((config) => {
  // Import lazily to avoid circular deps
  const token = localStorage.getItem('auth_token')
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  addAppHeaders(config.headers)
  return config
})

/** Phase 27: the server says this login's role or permissions are out of date. */
const SESSION_REFRESH_HEADER = 'x-session-refresh'
const SESSION_REFRESH_GAP_MS = 60_000
let lastSessionRefresh = -Infinity

/** Renew the login quietly (at most once a minute) so menus follow the admin's change. */
function renewIfAsked(response: { headers?: any; config?: { url?: string } } | undefined) {
  const headers = response?.headers
  const value =
    typeof headers?.get === 'function'
      ? headers.get(SESSION_REFRESH_HEADER)
      : headers?.[SESSION_REFRESH_HEADER]
  if (String(value ?? '') !== '1') return
  if (String(response.config?.url ?? '').endsWith('/auth/refresh')) return
  const now = Date.now()
  if (now - lastSessionRefresh < SESSION_REFRESH_GAP_MS) return
  lastSessionRefresh = now
  // Imported lazily: the auth store imports this file
  import('../stores/auth').then(({ useAuthStore }) => useAuthStore().refreshToken()).catch(() => {})
}

/** Tests only: forget the last renewal. */
export function resetSessionRefresh() {
  lastSessionRefresh = -Infinity
}

// Response interceptor: renew on X-Session-Refresh, handle 401 / 403
api.interceptors.response.use(
  (response) => {
    renewIfAsked(response)
    return response
  },
  async (error) => {
    const status = error.response?.status
    renewIfAsked(error.response)

    if (status === 401) {
      localStorage.removeItem('auth_token')
      localStorage.removeItem('farm_id')
      localStorage.removeItem('farm_code')
      localStorage.removeItem('super_admin_token')
      localStorage.removeItem('active_farm_name')
      // Also clear IndexedDB so hydrate() won't restore the invalid session
      try {
        await db.auth.delete('session')
      } catch {
        /* ignore */
      }
      closeDb()
      if (window.location.pathname !== '/login') {
        window.location.href = '/login'
      }
    }

    // 403 — show global toast for permission denied
    if (status === 403) {
      const { show } = useToast()
      show(i18n.global.t('errors.permissionDenied'), 'error')
    }

    return Promise.reject(error)
  }
)

export default api
