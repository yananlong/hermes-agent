// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const primaryRequest = vi.fn(async (method: string, params: Record<string, unknown>) => ({ method, params }))

vi.mock('@/hermes', () => ({
  HermesGateway: class {
    connectionState = 'open'
    request = primaryRequest
    connect = vi.fn(async () => undefined)
    close = vi.fn()
    onEvent = vi.fn(() => () => undefined)
    onState = vi.fn(() => () => undefined)
  },
  setApiRequestConnection: vi.fn()
}))
vi.mock('@/store/session', () => ({ setConnection: vi.fn(), setGatewayState: vi.fn() }))
vi.mock('@/store/notify-baseline', () => ({ markNativeNotifyBaseline: vi.fn() }))

const {
  closeSecondaryGateways,
  configureGatewayRegistry,
  requestGatewayForProfile,
  setPrimaryGateway,
  setPrimaryGatewayConnectionId
} = await import('./gateway')
const { foreignStatusRequest } = await import('../app/session-import/api')
const { requestForSessionProfile } = await import('./session-request-router')

beforeEach(() => {
  primaryRequest.mockClear()
  closeSecondaryGateways()
  configureGatewayRegistry({ onEvent: vi.fn() })
  setPrimaryGateway({ connectionState: 'open', request: primaryRequest } as never, 'default')
  setPrimaryGatewayConnectionId('remote', 'remote', 'default')
  ;(window as unknown as { hermesDesktop: unknown }).hermesDesktop = {
    getConnection: vi.fn(async (profile: string) => ({ profile, sharedPrimary: true })),
    getConnectionFor: vi.fn(async () => ({ sharedRemote: true, sharedPrimary: true }))
  }
})

afterEach(() => {
  closeSecondaryGateways()
  delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
  vi.clearAllMocks()
})

describe('owner target profile dispatch', () => {
  it('foreignStatusRequest keeps targetProfile on a shared-primary alias route', async () => {
    await foreignStatusRequest({ connectionId: 'remote', profile: 'desktop-alias', targetProfile: 'work' })

    expect(primaryRequest).toHaveBeenCalledWith('session.foreign.status', { profile: 'work' }, 30_000, undefined)
  })

  it('requestGatewayForProfile keeps an explicit targetProfile on a shared profile route', async () => {
    await requestGatewayForProfile('desktop-alias', 'session.foreign.status', { profile: 'work' }, 30_000, undefined, {
      targetProfile: 'work'
    })

    expect(primaryRequest).toHaveBeenCalledWith('session.foreign.status', { profile: 'work' }, 30_000, undefined)
  })

  it('requestForSessionProfile keeps the owner targetProfile on a shared-primary alias route', async () => {
    const ambient = vi.fn()

    await requestForSessionProfile(
      { connectionId: 'remote', profile: 'desktop-alias', targetProfile: 'work' },
      ambient as never,
      'session.resume',
      { profile: 'desktop-alias', session_id: 'stored-1' },
      30_000,
      undefined
    )

    expect(primaryRequest).toHaveBeenCalledWith(
      'session.resume',
      { profile: 'work', session_id: 'stored-1' },
      30_000,
      undefined
    )
    expect(ambient).not.toHaveBeenCalled()
  })
})
