import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent } from 'vue'

const push = vi.fn()
const route = { meta: {} as Record<string, unknown> }
vi.mock('vue-router', () => ({
  useRouter: () => ({ push, currentRoute: { value: route } }),
}))
const auth = { isAuthenticated: true, hydrated: true }
vi.mock('../stores/auth', () => ({ useAuthStore: () => auth }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (k: string) => k }) }))
const show = vi.fn()
vi.mock('../composables/useToast', () => ({ useToast: () => ({ show }) }))

import { usePushNavigation, isAppPath } from '../composables/usePushNavigation'

let handler: (e: any) => void

beforeEach(() => {
  vi.clearAllMocks()
  route.meta = {}
  auth.isAuthenticated = true
  auth.hydrated = true
  vi.stubGlobal('navigator', {
    serviceWorker: {
      addEventListener: (_: string, fn: (e: any) => void) => (handler = fn),
      removeEventListener: vi.fn(),
    },
  })
  mount(
    defineComponent({
      setup() {
        usePushNavigation()
        return () => null
      },
    })
  )
})

describe('usePushNavigation', () => {
  it('goes to the alert list when the worker is not in a form', () => {
    handler({ data: { type: 'NAVIGATE', url: '/breed/notifications?type=heat' } })
    expect(push).toHaveBeenCalledWith('/breed/notifications?type=heat')
    expect(show).not.toHaveBeenCalled()
  })

  it('does not move away from a form: shows a toast with an Open button instead', () => {
    route.meta = { form: true }
    handler({ data: { type: 'NAVIGATE', url: '/breed/notifications' } })
    expect(push).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalledTimes(1)
    const action = show.mock.calls[0][3]
    action.onClick()
    expect(push).toHaveBeenCalledWith('/breed/notifications')
  })

  it('ignores other messages and addresses outside the app', () => {
    handler({ data: { type: 'RUN_SYNC' } })
    handler({ data: { type: 'NAVIGATE', url: 'https://evil.example/' } })
    handler({ data: { type: 'NAVIGATE', url: '//evil.example/' } })
    expect(push).not.toHaveBeenCalled()
    expect(isAppPath('/breed')).toBe(true)
    expect(isAppPath('//x')).toBe(false)
  })

  it('drops a tap that arrives on the login screen or before the session is restored', () => {
    auth.hydrated = false
    handler({ data: { type: 'NAVIGATE', url: '/breed/notifications' } })
    auth.hydrated = true
    auth.isAuthenticated = false
    handler({ data: { type: 'NAVIGATE', url: '/breed/notifications' } })
    expect(push).not.toHaveBeenCalled()
    expect(show).not.toHaveBeenCalled()
  })
})
