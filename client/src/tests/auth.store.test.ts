import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { useAuthStore, gainedRead } from '../stores/auth'
import _api from '../services/api'
import db from '../db/indexedDB'
import type { MockedApi } from './helpers/mockedApi'
import { releasePhone } from '../services/pushRelease'
import { isLeavingFarm, saveBeforeLeavingFarm } from '../services/beforeLeaveFarm'
import { connection, getPending, pushChanges, requestFullPull, sync } from '../services/syncManager'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: {
    post: vi.fn(),
  },
}))

// Real connection state; only the queue calls are replaced
vi.mock('../services/syncManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/syncManager')>()),
  pushChanges: vi.fn().mockResolvedValue(undefined),
  getPending: vi.fn().mockResolvedValue([]),
  requestFullPull: vi.fn().mockResolvedValue(undefined),
  sync: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../services/pushRelease', () => ({ releasePhone: vi.fn().mockResolvedValue(undefined) }))

vi.mock('../db/indexedDB', () => ({
  default: {
    auth: {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
  },
  initDb: vi.fn().mockResolvedValue(undefined),
  closeDb: vi.fn(),
}))

// setup.js creates fresh Pinia before each test via setActivePinia(createPinia())
describe('useAuthStore', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  describe('isAuthenticated', () => {
    it('is false when no token is set', () => {
      const store = useAuthStore()
      expect(store.isAuthenticated).toBe(false)
    })

    it('is true when token is set', () => {
      const store = useAuthStore()
      store.token = 'abc123'
      expect(store.isAuthenticated).toBe(true)
    })
  })

  describe('isAdmin', () => {
    it('is false when user is null', () => {
      const store = useAuthStore()
      expect(store.isAdmin).toBe(false)
    })

    it('is true for admin role', () => {
      const store = useAuthStore()
      store.user = { role: 'admin', permissions: [] }
      expect(store.isAdmin).toBe(true)
    })

    it('is false for worker role', () => {
      const store = useAuthStore()
      store.user = { role: 'worker', permissions: [] }
      expect(store.isAdmin).toBe(false)
    })
  })

  describe('canManageAnimals', () => {
    it('is false when user is null', () => {
      const store = useAuthStore()
      expect(store.canManageAnimals).toBe(false)
    })

    it('is true for admin role regardless of permissions', () => {
      const store = useAuthStore()
      store.user = { role: 'admin', permissions: [] }
      expect(store.canManageAnimals).toBe(true)
    })

    it('is true for worker with can_manage_animals permission', () => {
      const store = useAuthStore()
      store.user = { role: 'worker', permissions: ['can_manage_animals'] }
      expect(store.canManageAnimals).toBe(true)
    })

    it('is false for worker without the permission', () => {
      const store = useAuthStore()
      store.user = { role: 'worker', permissions: ['can_view_reports'] }
      expect(store.canManageAnimals).toBe(false)
    })

    it('is false for worker with no permissions array', () => {
      const store = useAuthStore()
      store.user = { role: 'worker' }
      expect(store.canManageAnimals).toBe(false)
    })
  })

  describe('hasPermission', () => {
    it('returns true for admin regardless of permissions array', () => {
      const store = useAuthStore()
      store.user = { role: 'admin', permissions: [] }
      expect(store.hasPermission('can_record_milk')).toBe(true)
      expect(store.hasPermission('can_view_analytics')).toBe(true)
    })

    it('returns true for worker with the specific permission', () => {
      const store = useAuthStore()
      store.user = { role: 'worker', permissions: ['can_record_milk', 'can_log_issues'] }
      expect(store.hasPermission('can_record_milk')).toBe(true)
      expect(store.hasPermission('can_log_issues')).toBe(true)
    })

    it('returns false for worker without the permission', () => {
      const store = useAuthStore()
      store.user = { role: 'worker', permissions: ['can_record_milk'] }
      expect(store.hasPermission('can_view_analytics')).toBe(false)
    })

    it('returns false when user is null', () => {
      const store = useAuthStore()
      expect(store.hasPermission('can_record_milk')).toBe(false)
    })
  })

  describe('login', () => {
    it('sets token and user on the store after successful login', async () => {
      api.post.mockResolvedValue({
        data: { token: 'tok123', user: { role: 'admin', username: 'admin' } },
      })
      const store = useAuthStore()
      await store.login('admin', 'admin123')
      expect(store.token).toBe('tok123')
      expect(store.user.role).toBe('admin')
    })

    it('persists token to localStorage after login', async () => {
      api.post.mockResolvedValue({
        data: { token: 'tok123', user: { role: 'admin' } },
      })
      const store = useAuthStore()
      await store.login('admin', 'admin123')
      expect(localStorage.getItem('auth_token')).toBe('tok123')
    })
  })

  describe('login on a weak signal', () => {
    const token = () =>
      `h.${btoa(JSON.stringify({ id: 'u-1', exp: Math.floor(Date.now() / 1000) + 3600 }))}.s`
    const cachedSession = (username: string) => ({
      key: 'session',
      token: token(),
      user: { id: 'u-1', username, role: 'worker', permissions: [] },
    })

    beforeEach(() => {
      api.post.mockReset()
      localStorage.setItem('farm_id', 'farm-1')
      localStorage.setItem('farm_code', 'FARM')
    })
    afterEach(() => {
      connection.value = 'online'
      vi.mocked(db.auth.get).mockResolvedValue(null)
    })

    it('uses the cached session of the same user without a request', async () => {
      connection.value = 'weak'
      vi.mocked(db.auth.get).mockResolvedValue(cachedSession('Sipho'))
      const store = useAuthStore()

      const out = await store.loginPin('sipho', '1234', 'FARM')

      expect(api.post).not.toHaveBeenCalled()
      expect(out.user.username).toBe('Sipho')
      expect(store.isOfflineMode).toBe(true)
    })

    it("never opens another user's cached session: asks the server", async () => {
      connection.value = 'weak'
      vi.mocked(db.auth.get).mockResolvedValue(cachedSession('thabo'))
      api.post.mockResolvedValue({ data: { token: 'tok', user: { role: 'worker' } } })

      await useAuthStore().loginPin('sipho', '1234', 'FARM')

      expect(api.post).toHaveBeenCalledWith('/auth/login-pin', expect.any(Object), {
        timeout: 8000,
      })
    })

    it('a different farm code never opens the cached session: asks the server', async () => {
      connection.value = 'weak'
      vi.mocked(db.auth.get).mockResolvedValue(cachedSession('sipho'))
      api.post.mockResolvedValue({ data: { token: 'tok', user: { role: 'worker' } } })

      await useAuthStore().loginPin('sipho', '1234', 'OTHER')

      expect(api.post).toHaveBeenCalledTimes(1)
    })

    it('online: the server is asked first, even with a cached session', async () => {
      vi.mocked(db.auth.get).mockResolvedValue(cachedSession('admin'))
      api.post.mockResolvedValue({ data: { token: 'tok', user: { role: 'admin' } } })

      await useAuthStore().login('admin', 'pw')

      expect(api.post).toHaveBeenCalledTimes(1)
    })
  })

  describe('remember me', () => {
    beforeEach(() => {
      api.post.mockReset()
      api.post.mockResolvedValue({ data: { token: 'tok', user: { role: 'admin' } } })
    })

    it('login posts remember_me: true when rememberMe is true', async () => {
      await useAuthStore().login('admin', 'pw', 'FARM', true)
      expect(api.post).toHaveBeenCalledWith(
        '/auth/login',
        expect.objectContaining({ remember_me: true }),
        { timeout: 8000 }
      )
    })

    it('login omits remember_me by default', async () => {
      await useAuthStore().login('admin', 'pw', 'FARM')
      expect(api.post.mock.calls[0][1]).not.toHaveProperty('remember_me')
    })

    it('loginPin posts remember_me: true when rememberMe is true', async () => {
      await useAuthStore().loginPin('sipho', '1234', 'FARM', true)
      expect(api.post).toHaveBeenCalledWith(
        '/auth/login-pin',
        {
          username: 'sipho',
          pin: '1234',
          farm_code: 'FARM',
          remember_me: true,
        },
        { timeout: 8000 }
      )
    })

    it('loginPin omits remember_me by default', async () => {
      await useAuthStore().loginPin('sipho', '1234', 'FARM')
      expect(api.post.mock.calls[0][1]).not.toHaveProperty('remember_me')
    })
  })

  describe('hydrate silent renewal', () => {
    const DAY_SEC = 86_400
    const nowSec = () => Math.floor(Date.now() / 1000)

    // Remember-me token issued 2 days ago: older than the daily renewal age, far from expiry
    const staleRememberClaims = () => ({
      remember_me: true,
      iat: nowSec() - 2 * DAY_SEC,
      exp: nowSec() + 88 * DAY_SEC,
    })

    function makeJwt(claims: Record<string, unknown>): string {
      const payload = { id: 'u1', username: 'admin', role: 'admin', permissions: [], ...claims }
      return `h.${btoa(JSON.stringify(payload))}.s`
    }

    async function hydrateWith(claims: Record<string, unknown>) {
      const jwt = makeJwt(claims)
      localStorage.setItem('auth_token', jwt)
      const store = useAuthStore()
      await store.hydrate()
      await flushPromises()
      return { store, jwt }
    }

    const refreshCalls = () => api.post.mock.calls.filter((call) => call[0] === '/auth/refresh')

    beforeEach(() => {
      api.post.mockReset()
      api.post.mockResolvedValue({ data: { token: 'new.tok.en', user: { role: 'admin' } } })
      vi.mocked(db.auth.put).mockClear()
    })

    it('refreshes a remember-me token older than a day', async () => {
      const { store } = await hydrateWith(staleRememberClaims())

      expect(refreshCalls()).toHaveLength(1)
      expect(store.token).toBe('new.tok.en')
    })

    it('does not refresh a remember-me token issued an hour ago', async () => {
      const { store } = await hydrateWith({
        remember_me: true,
        iat: nowSec() - 3600,
        exp: nowSec() + 89 * DAY_SEC,
      })

      expect(store.isAuthenticated).toBe(true)
      expect(refreshCalls()).toHaveLength(0)
    })

    it('does not refresh an old non-remember token that is far from expiry', async () => {
      const { store } = await hydrateWith({
        iat: nowSec() - 2 * DAY_SEC,
        exp: nowSec() + 5 * DAY_SEC,
      })

      expect(store.isAuthenticated).toBe(true)
      expect(refreshCalls()).toHaveLength(0)
    })

    it('still refreshes any token within an hour of expiry', async () => {
      await hydrateWith({ iat: nowSec() - DAY_SEC, exp: nowSec() + 30 * 60 })

      expect(refreshCalls()).toHaveLength(1)
    })

    it('does not refresh a remember-me token without iat', async () => {
      const { store } = await hydrateWith({ remember_me: true, exp: nowSec() + 90 * DAY_SEC })

      expect(store.isAuthenticated).toBe(true)
      expect(refreshCalls()).toHaveLength(0)
    })

    it('does not refresh a remember-me token with a future iat', async () => {
      const { store } = await hydrateWith({
        remember_me: true,
        iat: nowSec() + 3600,
        exp: nowSec() + 90 * DAY_SEC,
      })

      expect(store.isAuthenticated).toBe(true)
      expect(refreshCalls()).toHaveLength(0)
    })

    it('keeps the session unchanged when the refresh fails offline', async () => {
      api.post.mockRejectedValue(new Error('Network Error'))

      const { store, jwt } = await hydrateWith(staleRememberClaims())

      expect(refreshCalls()).toHaveLength(1)
      expect(store.isAuthenticated).toBe(true)
      expect(store.token).toBe(jwt)
      expect(store.user.username).toBe('admin')
      expect(localStorage.getItem('auth_token')).toBe(jwt)
    })

    it('stores the renewed token and user everywhere on success', async () => {
      api.post.mockResolvedValue({
        data: {
          token: 'fresh.tok.en',
          user: { role: 'admin', username: 'admin', full_name: 'New' },
        },
      })
      const { store } = await hydrateWith(staleRememberClaims())

      expect(store.token).toBe('fresh.tok.en')
      expect(store.user.full_name).toBe('New')
      expect(localStorage.getItem('auth_token')).toBe('fresh.tok.en')
      expect(db.auth.put).toHaveBeenLastCalledWith({
        key: 'session',
        token: 'fresh.tok.en',
        user: expect.objectContaining({ full_name: 'New' }),
      })
    })

    it('ignores a refresh response that arrives after logout', async () => {
      let resolveRefresh: (value: unknown) => void = () => {}
      api.post.mockReturnValue(new Promise((resolve) => (resolveRefresh = resolve)))
      localStorage.setItem('auth_token', makeJwt(staleRememberClaims()))
      const store = useAuthStore()
      await store.hydrate()
      await store.logout()
      vi.mocked(db.auth.put).mockClear()

      resolveRefresh({ data: { token: 'late.tok.en', user: { role: 'admin' } } })
      await flushPromises()

      expect(store.token).toBeNull()
      expect(store.user).toBeNull()
      expect(localStorage.getItem('auth_token')).toBeNull()
      expect(db.auth.put).not.toHaveBeenCalled()
    })
  })

  describe('logout', () => {
    it('clears token and user', async () => {
      const store = useAuthStore()
      store.token = 'abc'
      store.user = { role: 'admin' }
      await store.logout()
      expect(store.token).toBeNull()
      expect(store.user).toBeNull()
    })

    it("stops this phone's breeding alerts while the token is still valid", async () => {
      const store = useAuthStore()
      store.token = 'abc'
      let tokenDuringRelease: string | null = null
      vi.mocked(releasePhone).mockImplementationOnce(async () => {
        tokenDuringRelease = store.token
      })
      await store.logout()
      expect(releasePhone).toHaveBeenCalled()
      expect(tokenDuringRelease).toBe('abc')
    })

    it('pushes the queue first when online, never on a weak signal (no waiting on the link)', async () => {
      vi.mocked(pushChanges).mockClear()
      // A background herd load of an earlier test may have marked the (mocked) link weak
      connection.value = 'online'
      const store = useAuthStore()
      store.token = 'abc'
      await store.logout()
      expect(pushChanges).toHaveBeenCalledTimes(1)

      vi.mocked(pushChanges).mockClear()
      connection.value = 'weak'
      store.token = 'abc'
      await store.logout()
      connection.value = 'online'
      expect(pushChanges).not.toHaveBeenCalled()
    })

    it('removes token from localStorage', async () => {
      const store = useAuthStore()
      localStorage.setItem('auth_token', 'abc')
      await store.logout()
      expect(localStorage.getItem('auth_token')).toBeNull()
    })
  })

  describe('switch farm', () => {
    it('keeps the stored farm code the current farm, for offline login', async () => {
      localStorage.setItem('farm_code', 'OLD')
      vi.mocked(getPending).mockResolvedValue([])
      const store = useAuthStore()
      store.myFarms = [{ id: 'farm-2', name: 'Two', code: 'NEW' }]
      api.post.mockReset()
      api.post.mockResolvedValue({
        data: { token: 'tok', user: { role: 'admin', farm_id: 'farm-2' } },
      })

      await store.switchFarm('farm-2')

      expect(localStorage.getItem('farm_code')).toBe('NEW')
    })
  })

  describe('switch farm on a weak signal', () => {
    it('does not push (it would only wait): the farmer is told what is still waiting', async () => {
      connection.value = 'weak'
      vi.mocked(getPending).mockResolvedValue([{ attempts: 0 }] as never)
      vi.mocked(pushChanges).mockClear()

      await expect(useAuthStore().switchFarm('farm-2')).rejects.toMatchObject({
        message: 'PENDING_SYNC',
        pendingCount: 1,
      })
      expect(pushChanges).not.toHaveBeenCalled()
      connection.value = 'online'
      vi.mocked(getPending).mockResolvedValue([])
    })
  })
})

describe('leaving a farm saves what was just typed first, under the login it was typed with', () => {
  const save = vi.fn()
  beforeEach(() => {
    vi.mocked(getPending).mockResolvedValue([])
    localStorage.setItem('auth_token', 'farm-token')
    save.mockReset()
    save.mockImplementation(async () => {
      tokenAtSave = localStorage.getItem('auth_token')
    })
    tokenAtSave = null
    saveBeforeLeavingFarm('test', save)
  })
  afterEach(() => saveBeforeLeavingFarm('test', async () => {}))
  let tokenAtSave: string | null = null

  it.each(['switchFarm', 'enterFarm', 'exitFarm', 'logout'] as const)('%s', async (action) => {
    localStorage.setItem('super_admin_token', 'super')
    const store = useAuthStore()
    vi.mocked(api.post).mockRejectedValue(new Error('stop here'))
    await (store[action] as (id: string) => Promise<void>)('farm-2').catch(() => {})
    expect(save).toHaveBeenCalled()
    expect(tokenAtSave).toBe('farm-token')
    expect(isLeavingFarm.value).toBe(false)
  })
})

// Phase 27: the server answered X-Session-Refresh; the renewed login may open new features
describe('refreshToken after a permission change', () => {
  const worker = (permissions: string[]) => ({ id: 'w1', role: 'worker', permissions })

  beforeEach(() => {
    vi.mocked(requestFullPull).mockClear()
    vi.mocked(sync).mockClear()
  })

  it('a gained permission asks for a full pull and a sync', async () => {
    const store = useAuthStore()
    store.token = 't1'
    store.user = worker(['can_record_milk'])
    api.post.mockResolvedValueOnce({
      data: { token: 't2', user: worker(['can_record_milk', 'can_log_breeding']) },
    })
    await store.refreshToken()
    expect(store.token).toBe('t2')
    expect(store.user.permissions).toContain('can_log_breeding')
    expect(requestFullPull).toHaveBeenCalledTimes(1)
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('a lost permission needs no full pull', async () => {
    const store = useAuthStore()
    store.token = 't1'
    store.user = worker(['can_record_milk', 'can_log_breeding'])
    api.post.mockResolvedValueOnce({ data: { token: 't2', user: worker(['can_record_milk']) } })
    await store.refreshToken()
    expect(store.user.permissions).toEqual(['can_record_milk'])
    expect(requestFullPull).not.toHaveBeenCalled()
  })

  it('a failed renewal keeps the session', async () => {
    const store = useAuthStore()
    store.token = 't1'
    store.user = worker([])
    api.post.mockRejectedValueOnce(new Error('offline'))
    await store.refreshToken()
    expect(store.token).toBe('t1')
    expect(requestFullPull).not.toHaveBeenCalled()
  })

  it('gainedRead: added permission or made admin counts, the rest does not', () => {
    expect(gainedRead(worker(['a']), worker(['a', 'b']))).toBe(true)
    expect(gainedRead(worker(['a', 'b']), worker(['b', 'a']))).toBe(false)
    expect(gainedRead(worker(['a']), { ...worker([]), role: 'admin' })).toBe(true)
    expect(gainedRead({ ...worker([]), role: 'admin' }, worker(['a']))).toBe(false)
    expect(gainedRead(null, worker(['a']))).toBe(false)
  })
})
