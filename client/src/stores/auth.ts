import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '../services/api'
import db, { initDb, closeDb } from '../db/indexedDB'
import {
  WRITE_TIMEOUT_MS,
  connection,
  initialSync,
  isOfflineError,
  isOnline,
  pushChanges,
  getPending,
  isSyncing,
  requestFullPull,
  sync,
} from '../services/syncManager'
import { useFeatureFlagsStore } from './featureFlags'
import { useFarmSettingsStore } from './farmSettings'
import { releasePhone } from '../services/pushRelease'
import { leaveFarm } from '../services/beforeLeaveFarm'

/** The new user may read something the old one could not (permission added, or made admin). */
export function gainedRead(before: any, after: any): boolean {
  if (!before || !after) return false
  const elevated = (u: any) => u.role === 'admin' || u.role === 'super_admin'
  if (elevated(before)) return false
  if (elevated(after)) return true
  const had = new Set<string>(Array.isArray(before.permissions) ? before.permissions : [])
  return (Array.isArray(after.permissions) ? after.permissions : []).some(
    (p: string) => !had.has(p)
  )
}

// Remember-me tokens are renewed on app open once older than this. Renewal is
// age-based because these tokens last ~90 days, so the near-expiry rule alone
// would almost never fire; a daily refresh keeps sliding the expiry window.
const REMEMBER_RENEWAL_AGE_MS = 24 * 60 * 60 * 1000
// Any token within this window of expiry is renewed on app open
const NEAR_EXPIRY_MS = 60 * 60 * 1000

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string | null>(null)
  const user = ref<any>(null)
  const hydrated = ref(false)
  const isOfflineMode = ref(false)
  const tempToken = ref<string | null>(null)
  const pending2fa = ref(false)
  const pending2faSetup = ref(false)

  // Farm switcher: list of farms the current user has access to
  const myFarms = ref<any[]>([])

  const storedFarmName = localStorage.getItem('active_farm_name')
  const activeFarmName = ref<string | null>(
    storedFarmName !== null && storedFarmName !== '' ? storedFarmName : null
  )

  const isAuthenticated = computed(() => !!token.value)
  const isAdmin = computed(() => user.value?.role === 'admin' || user.value?.role === 'super_admin')
  const isSuperAdmin = computed(() => user.value?.role === 'super_admin')
  const isInFarmContext = computed(() => isSuperAdmin.value && activeFarmName.value !== null)

  function hasPermission(perm: string): boolean {
    if (user.value?.role === 'admin' || user.value?.role === 'super_admin') return true
    return (user.value?.permissions || []).includes(perm)
  }

  const canManageAnimals = computed(() => hasPermission('can_manage_animals'))

  async function hydrate() {
    if (hydrated.value) return
    try {
      const storedFarmId = localStorage.getItem('farm_id')

      // Try IndexedDB first (has richer user data from setSession)
      let restored = false
      let restoredPayload: any = null
      if (storedFarmId) {
        try {
          await initDb(storedFarmId)
          const stored = await db.auth.get('session')
          if (stored?.token) {
            const payload = decodeToken(stored.token)
            if (!payload) {
              await db.auth.delete('session')
              localStorage.removeItem('auth_token')
            } else {
              token.value = stored.token
              user.value = stored.user
              localStorage.setItem('auth_token', stored.token)
              restored = true
              restoredPayload = payload
            }
          }
        } catch {
          // IndexedDB unavailable — fall through to localStorage
        }
      }

      // Fallback: restore from localStorage token (survives IndexedDB eviction)
      if (!restored) {
        const storedToken = localStorage.getItem('auth_token')
        if (storedToken) {
          const payload = decodeToken(storedToken)
          if (!payload) {
            localStorage.removeItem('auth_token')
          } else {
            token.value = storedToken
            user.value = {
              id: payload.id,
              username: payload.username,
              full_name: payload.full_name,
              role: payload.role,
              permissions: payload.permissions || [],
              language: payload.language,
              farm_id: payload.farm_id || null,
              token_version: payload.token_version ?? 0,
              species_code: payload.species_code || undefined,
            }
            restored = true
            restoredPayload = payload
            // Re-initialize DB (may have failed above, or farm_id came from token only)
            if (payload.farm_id && !storedFarmId) {
              localStorage.setItem('farm_id', String(payload.farm_id))
            }
            try {
              await initDb(payload.farm_id || null)
              // Persist session to IndexedDB for future hydrations
              await db.auth.put({ key: 'session', token: storedToken, user: user.value })
            } catch {
              // DB still unavailable — continue without it
            }
          }
        }
      }

      if (restored && restoredPayload) {
        // Missing exp disables the near-expiry rule; missing iat disables the remember-me age rule
        const msUntilExpiry = restoredPayload.exp
          ? restoredPayload.exp * 1000 - Date.now()
          : Infinity
        const tokenAgeMs =
          typeof restoredPayload.iat === 'number' ? Date.now() - restoredPayload.iat * 1000 : 0
        const nearExpiry = msUntilExpiry < NEAR_EXPIRY_MS
        const staleRemember =
          restoredPayload.remember_me === true && tokenAgeMs > REMEMBER_RENEWAL_AGE_MS
        if (nearExpiry || staleRemember) refreshToken().catch(() => {})
        // Restore feature flags + species (super-admin without farm context skips)
        if (restoredPayload.role !== 'super_admin' || restoredPayload.farm_id) {
          const featureFlagsStore = useFeatureFlagsStore()
          featureFlagsStore.fetchFlags().catch(() => {})
          useFarmSettingsStore()
            .load()
            .catch(() => {})
          import('./species')
            .then(({ useSpeciesStore }) => {
              useSpeciesStore()
                .fetchAll()
                .catch(() => {})
            })
            .catch(() => {})
        }
      }
    } catch {
      // Unexpected error — continue unauthenticated
    } finally {
      hydrated.value = true
    }
  }

  async function refreshToken() {
    const sentToken = token.value
    try {
      const { data } = await api.post('/auth/refresh')
      // Session changed (logout / login / farm switch) while in flight — drop the stale response
      if (token.value !== sentToken) return
      const before = user.value
      token.value = data.token
      user.value = data.user
      localStorage.setItem('auth_token', data.token)
      await db.auth.put({ key: 'session', token: data.token, user: data.user })
      // Phase 27: a newly allowed feature's older records never come with an
      // incremental pull: the next pull is a full one (this farm's queue only)
      if (gainedRead(before, data.user)) {
        await requestFullPull()
        sync().catch(() => {})
      }
    } catch {
      // Offline or failed — continue with current token
    }
  }

  async function setSession(data: any) {
    token.value = data.token
    user.value = data.user
    isOfflineMode.value = false
    tempToken.value = null
    pending2fa.value = false
    pending2faSetup.value = false
    localStorage.setItem('auth_token', data.token)
    if (data.user?.farm_id) {
      localStorage.setItem('farm_id', data.user.farm_id)
    }
    // Initialize farm-scoped IndexedDB before any DB writes
    await initDb(data.user?.farm_id)
    await db.auth.put({ key: 'session', token: data.token, user: data.user })
    // Super-admin without farm context — skip farm-scoped fetches
    if (data.user?.role === 'super_admin' && !data.user?.farm_id) return
    const featureFlagsStore = useFeatureFlagsStore()
    featureFlagsStore.fetchFlags().catch(() => {})
    useFarmSettingsStore()
      .load()
      .catch(() => {})
    const { useSpeciesStore } = await import('./species')
    const speciesStore = useSpeciesStore()
    speciesStore.fetchAll().catch(() => {})
    initialSync().catch(() => {})
    // Eagerly fetch animals after login
    const { useAnimalsStore } = await import('./animals')
    const animalsStore = useAnimalsStore()
    animalsStore.fetchAll().catch(() => {})
    // Load farm list for farm switcher (non-super-admin only)
    fetchMyFarms().catch(() => {})
  }

  function decodeToken(jwt: string): any {
    try {
      const parts = jwt.split('.')
      if (parts.length !== 3) return null
      const payload = JSON.parse(atob(parts[1]))
      if (payload.exp && payload.exp * 1000 < Date.now()) return null
      return payload
    } catch {
      return null
    }
  }

  /**
   * Log in with the session this phone kept, without the server. Only the user who
   * owns that session (a shared phone must not open someone else's login).
   */
  async function tryOfflineLogin(username: string, farmCode?: string): Promise<boolean> {
    try {
      // Ensure farm-scoped DB is initialized for offline reads
      const storedFarmId = localStorage.getItem('farm_id')
      if (!storedFarmId) return false
      await initDb(storedFarmId)

      const stored = await db.auth.get('session')
      if (!stored?.token) return false
      const sameUser =
        String(stored.user?.username ?? '').toLowerCase() === username.trim().toLowerCase()
      if (!sameUser) return false
      // A farm code typed for another farm never opens this farm's session
      const storedFarmCode = (localStorage.getItem('farm_code') || '').toUpperCase()
      if (farmCode && farmCode.trim().toUpperCase() !== storedFarmCode) return false

      const payload = decodeToken(stored.token)
      if (!payload) return false

      token.value = stored.token
      user.value = stored.user
      isOfflineMode.value = true
      localStorage.setItem('auth_token', stored.token)
      return true
    } catch {
      return false
    }
  }

  /** Not online (weak signal or offline): the phone's own session first, no 15 s wait. */
  async function offlineLoginFirst(username: string, farmCode?: string) {
    if (connection.value === 'online') return null
    return (await tryOfflineLogin(username, farmCode))
      ? { token: token.value, user: user.value }
      : null
  }

  async function login(username: string, password: string, farmCode?: string, rememberMe = false) {
    const offline = await offlineLoginFirst(username, farmCode)
    if (offline) return offline
    try {
      const body: Record<string, string | boolean> = { username, password }
      if (farmCode) body.farm_code = farmCode
      if (rememberMe) body.remember_me = true

      const { data } = await api.post('/auth/login', body, { timeout: WRITE_TIMEOUT_MS })

      // 2FA flows
      if (data.requires_totp_setup) {
        tempToken.value = data.temp_token
        pending2faSetup.value = true
        if (farmCode) localStorage.setItem('farm_code', farmCode)
        return data
      }
      if (data.requires_2fa) {
        tempToken.value = data.temp_token
        pending2fa.value = true
        if (farmCode) localStorage.setItem('farm_code', farmCode)
        return data
      }

      await setSession(data)
      if (farmCode) localStorage.setItem('farm_code', farmCode)
      return data
    } catch (err) {
      if (isOfflineError(err)) {
        const offlineOk = await tryOfflineLogin(username, farmCode)
        if (offlineOk) return { token: token.value, user: user.value }
        throw new Error('offline-no-session')
      }
      throw err
    }
  }

  async function loginPin(username: string, pin: string, farmCode: string, rememberMe = false) {
    const offline = await offlineLoginFirst(username, farmCode)
    if (offline) return offline
    try {
      const body: Record<string, string | boolean> = { username, pin, farm_code: farmCode }
      if (rememberMe) body.remember_me = true
      const { data } = await api.post('/auth/login-pin', body, { timeout: WRITE_TIMEOUT_MS })
      await setSession(data)
      if (farmCode) localStorage.setItem('farm_code', farmCode)
      return data
    } catch (err) {
      if (isOfflineError(err)) {
        const offlineOk = await tryOfflineLogin(username, farmCode)
        if (offlineOk) return { token: token.value, user: user.value }
        throw new Error('offline-no-session')
      }
      throw err
    }
  }

  async function setup2fa() {
    const { data } = await api.post('/auth/setup-2fa', null, {
      headers: { Authorization: `Bearer ${tempToken.value}` },
    })
    return data
  }

  async function confirm2fa(code: string) {
    const { data } = await api.post(
      '/auth/confirm-2fa',
      { code },
      {
        headers: { Authorization: `Bearer ${tempToken.value}` },
      }
    )
    await setSession(data)
    return data
  }

  async function verify2fa(code: string) {
    const { data } = await api.post(
      '/auth/verify-2fa',
      { code },
      {
        headers: { Authorization: `Bearer ${tempToken.value}` },
      }
    )
    await setSession(data)
    return data
  }

  /** Load the list of farms this user has accounts on. */
  async function fetchMyFarms() {
    try {
      const { data } = await api.get('/auth/my-farms')
      myFarms.value = data
    } catch {
      // Non-critical — farm switcher just won't appear
    }
  }

  /**
   * Switch to a different farm the user is assigned to.
   * Issues a new JWT scoped to the target farm and re-initializes all stores.
   */
  async function switchFarm(farmId: string, { force = false } = {}) {
    // Flush pending sync queue before switching farms
    const allPending = await getPending()
    const recoverable = allPending.filter((e: any) => e.attempts < 5)
    if (recoverable.length > 0) {
      // Not online: a push would only wait on the link; the farmer is asked instead
      if (!isSyncing.value && isOnline.value) {
        try {
          await pushChanges()
        } catch {
          // Push failed (offline or server error) — handled below
        }
      }
      const remaining = (await getPending()).filter((e: any) => e.attempts < 5).length
      if (remaining > 0 && !force) {
        const err: any = new Error('PENDING_SYNC')
        err.pendingCount = remaining
        throw err
      }
    }

    const { data } = await api.post(`/auth/switch-farm/${farmId}`)
    await setSession(data)
    localStorage.setItem('last_farm_id', farmId)
    // Offline login checks the farm code against this: keep it the current farm's
    const code = myFarms.value.find((f: any) => f.id === farmId)?.code
    if (code) localStorage.setItem('farm_code', code)
    else localStorage.removeItem('farm_code')
  }

  async function enterFarm(farmId: string, { force = false } = {}) {
    // Flush pending sync queue before entering farm context
    const allPending = await getPending()
    const recoverable = allPending.filter((e: any) => e.attempts < 5)
    if (recoverable.length > 0) {
      // Not online: a push would only wait on the link; the farmer is asked instead
      if (!isSyncing.value && isOnline.value) {
        try {
          await pushChanges()
        } catch {
          // Push failed — handled below
        }
      }
      const remaining = (await getPending()).filter((e: any) => e.attempts < 5).length
      if (remaining > 0 && !force) {
        const err: any = new Error('PENDING_SYNC')
        err.pendingCount = remaining
        throw err
      }
    }

    // Guard against double-entering — exit current farm context first
    if (localStorage.getItem('super_admin_token')) {
      await exitFarm()
    }
    // Save current super-admin token before switching context
    localStorage.setItem('super_admin_token', token.value!)
    const { data } = await api.post(`/farms/${farmId}/enter`)
    activeFarmName.value = data.farm?.name || 'Farm'
    localStorage.setItem('active_farm_name', activeFarmName.value)
    await setSession(data)
  }

  async function exitFarm() {
    const superToken = localStorage.getItem('super_admin_token')
    if (!superToken) return

    localStorage.removeItem('super_admin_token')
    localStorage.removeItem('active_farm_name')
    activeFarmName.value = null

    // Decode the original super-admin token to restore user data
    const payload = decodeToken(superToken)
    if (!payload) {
      // Super-admin token expired — full logout
      await logout()
      return
    }

    const userData = {
      id: payload.id,
      farm_id: payload.farm_id || null,
      username: payload.username,
      full_name: payload.full_name,
      role: payload.role,
      permissions: payload.permissions || [],
      language: payload.language,
      token_version: payload.token_version ?? 0,
    }

    token.value = superToken
    user.value = userData
    localStorage.setItem('auth_token', superToken)
    localStorage.removeItem('farm_id')
    localStorage.removeItem('farm_code')
    myFarms.value = []

    // Best-effort push before closing the farm-scoped DB (not on a bad link: the
    // changes stay queued anyway, and leaving must not wait a minute)
    try {
      if (isOnline.value) await pushChanges()
    } catch {
      // Ignore — offline or error; changes remain queued
    }

    // Close farm-scoped DB and re-init without farm context
    try {
      await db.auth.delete('session')
    } catch {
      /* may be closed */
    }
    await closeDb()
    await initDb(null)
    await db.auth.put({ key: 'session', token: superToken, user: userData })
  }

  async function logout() {
    // Last chance to save offline changes while the token is still valid.
    // closeDb() keeps the farm DB if anything is still queued. Not on a weak or no
    // signal: logging out must not wait on the link (the queue stays on the phone).
    try {
      if (token.value && isOnline.value) await pushChanges()
    } catch {
      // Offline or server error — the queue stays on the device
    }
    // Stop this phone's breeding alerts while the token still works (best effort)
    await releasePhone()
    token.value = null
    user.value = null
    isOfflineMode.value = false
    tempToken.value = null
    pending2fa.value = false
    pending2faSetup.value = false
    activeFarmName.value = null
    myFarms.value = []
    localStorage.removeItem('auth_token')
    localStorage.removeItem('farm_id')
    localStorage.removeItem('farm_code')
    localStorage.removeItem('super_admin_token')
    localStorage.removeItem('active_farm_name')
    try {
      await db.auth.delete('session')
    } catch {
      // DB may already be closed
    }
    await closeDb()
  }

  // Leaving a farm first saves what was just typed, under the login it was typed with
  return {
    token,
    user,
    hydrated,
    refreshToken,
    isOfflineMode,
    tempToken,
    activeFarmName,
    myFarms,
    isAuthenticated,
    isAdmin,
    isSuperAdmin,
    isInFarmContext,
    canManageAnimals,
    hasPermission,
    hydrate,
    login,
    loginPin,
    logout: () => leaveFarm(logout),
    setSession,
    setup2fa,
    confirm2fa,
    verify2fa,
    enterFarm: (farmId: string, options?: { force?: boolean }) =>
      leaveFarm(() => enterFarm(farmId, options)),
    exitFarm: () => leaveFarm(exitFarm),
    fetchMyFarms,
    switchFarm: (farmId: string, options?: { force?: boolean }) =>
      leaveFarm(() => switchFarm(farmId, options)),
  }
})
