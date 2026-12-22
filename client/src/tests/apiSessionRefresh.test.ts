// Phase 27: X-Session-Refresh from the server renews the login quietly, at most once a minute.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import api, { resetSessionRefresh } from '../services/api'

const refreshToken = vi.fn().mockResolvedValue(undefined)
vi.mock('../stores/auth', () => ({ useAuthStore: () => ({ refreshToken }) }))

/** Answer every request with this status and headers. */
function answer(status: number, headers: Record<string, string> = {}) {
  api.defaults.adapter = async (config: any) => {
    const response = { data: {}, status, statusText: String(status), headers, config }
    if (status >= 400) {
      const err: any = new Error(`status ${status}`)
      err.response = response
      err.config = config
      throw err
    }
    return response
  }
}

describe('api: quiet login renewal on X-Session-Refresh', () => {
  const realAdapter = api.defaults.adapter

  beforeEach(() => {
    refreshToken.mockClear()
    resetSessionRefresh()
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(() => {
    api.defaults.adapter = realAdapter
    vi.useRealTimers()
  })

  it('the header renews the login once', async () => {
    answer(200, { 'X-Session-Refresh': '1' })
    await api.get('/animals')
    await flushPromises()
    expect(refreshToken).toHaveBeenCalledTimes(1)
  })

  it('two answers within a minute renew once; after a minute again', async () => {
    answer(200, { 'x-session-refresh': '1' })
    await api.get('/animals')
    await api.get('/milk-records')
    await flushPromises()
    expect(refreshToken).toHaveBeenCalledTimes(1)
    vi.setSystemTime(Date.now() + 61_000)
    await api.get('/animals')
    await flushPromises()
    expect(refreshToken).toHaveBeenCalledTimes(2)
  })

  it('no header, no renewal', async () => {
    answer(200)
    await api.get('/animals')
    await flushPromises()
    expect(refreshToken).not.toHaveBeenCalled()
  })

  it('a refused (403) answer with the header renews too, without a logout', async () => {
    answer(403, { 'x-session-refresh': '1' })
    await expect(api.post('/milk-records', {})).rejects.toThrow()
    await flushPromises()
    expect(refreshToken).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).not.toBe('/login')
  })

  it('never for the renewal answer itself', async () => {
    answer(200, { 'x-session-refresh': '1' })
    await api.post('/auth/refresh')
    await flushPromises()
    expect(refreshToken).not.toHaveBeenCalled()
  })
})
