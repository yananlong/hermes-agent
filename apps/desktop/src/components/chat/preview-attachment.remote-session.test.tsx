import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiRequestConnection, setSessionOwnerResolver } from '@/api/client'
import { PRIMARY_SESSION_VIEW, type SessionView, SessionViewProvider } from '@/app/chat/session-view'
import { PreviewAttachment } from '@/components/chat/preview-attachment'
import { $layoutTree, noteActiveTreeGroup } from '@/components/pane-shell/tree/store'
import type * as PreviewStore from '@/store/preview'
import { $activeSessionId, $connection, $currentCwd, $selectedStoredSessionId } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'

const { notifyError, openPreview } = vi.hoisted(() => ({
  notifyError: vi.fn(),
  openPreview: vi.fn()
}))

vi.mock('@/store/notifications', () => ({ notifyError }))

vi.mock('@/store/preview', async importOriginal => ({
  ...(await importOriginal<typeof PreviewStore>()),
  $previewTabSources: atom<string[]>([]),
  closePreviewForSource: vi.fn(),
  openPreview
}))

const SANDBOX_TARGET = 'sandbox:/mnt/data/eci-preview.html'
const SANDBOX_PATH = '/mnt/data/eci-preview.html'
const htmlDataUrl = `data:text/html;base64,${btoa('<h1>remote</h1>')}`

const api = vi.fn(async ({ path }: { path: string }): Promise<unknown> => {
  if (path.startsWith('/api/fs/read-data-url?')) {
    return { dataUrl: htmlDataUrl }
  }

  throw new Error(`unexpected path ${path}`)
})

function deferNextRead(): () => void {
  let release!: () => void

  api.mockImplementationOnce(
    () =>
      new Promise<{ dataUrl: string }>(resolve => {
        release = () => resolve({ dataUrl: htmlDataUrl })
      })
  )

  return () => release()
}

function makeTileView(storedId: string, runtimeId: string) {
  const $runtimeId = atom<string | null>(runtimeId)
  const $storedId = atom<string | null>(storedId)
  const view: SessionView = {
    ...PRIMARY_SESSION_VIEW,
    kind: 'tile',
    $cwd: atom('/remote/work'),
    $runtimeId,
    $storedId
  }

  return { $runtimeId, $storedId, view }
}

const normalizePreviewTarget = vi.fn(async (rawTarget: string) => ({
  kind: 'file' as const,
  label: rawTarget.split('/').filter(Boolean).pop() || rawTarget,
  path: rawTarget,
  previewKind: 'missing' as const,
  source: rawTarget,
  url: `file://${rawTarget}`
}))
const saveGatewayFile = vi.fn(async (_request: Record<string, unknown>) => ({ saved: true }))

const previousDesktop = window.hermesDesktop
const previousActiveSessionId = $activeSessionId.get()
const previousCwd = $currentCwd.get()
const previousSessionId = $selectedStoredSessionId.get()
let resetRealPreviewStore: (() => void) | null = null

describe('PreviewAttachment sandbox targets', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    openPreview.mockReset()
    delete window.document.documentElement.dataset.hermesDesktopHost
    $layoutTree.set(null)
    noteActiveTreeGroup(null)
    $activeSessionId.set(null)
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')
    $currentCwd.set('/remote/work')
    window.hermesDesktop = {
      api,
      normalizePreviewTarget,
      readFileText: vi.fn(async () => {
        throw new Error('local disk must not serve a sandbox alias')
      }),
      readFileDataUrl: vi.fn(async () => {
        throw new Error('local disk must not serve a sandbox alias')
      }),
      saveGatewayFile
    } as never
  })

  afterEach(() => {
    cleanup()
    openPreview.mockReset()
    resetRealPreviewStore?.()
    resetRealPreviewStore = null
    $layoutTree.set(null)
    noteActiveTreeGroup(null)
    $activeSessionId.set(previousActiveSessionId)
    $connection.set(null)
    $selectedStoredSessionId.set(previousSessionId)
    $currentCwd.set(previousCwd)
    setApiRequestConnection(null)
    setSessionOwnerResolver(null)
    delete window.document.documentElement.dataset.hermesDesktopHost
    window.hermesDesktop = previousDesktop
  })

  it('opens a sandbox card with the raw alias identity and the owning session read', async () => {
    render(<PreviewAttachment target={SANDBOX_TARGET} />)

    const open = await screen.findByRole('button', { name: 'Open preview' })
    expect((await screen.findAllByRole('button')).map(button => button.textContent)).toEqual([
      'Download',
      'Open preview'
    ])
    expect(normalizePreviewTarget).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(open)
    })

    expect(notifyError).not.toHaveBeenCalled()
    expect(openPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        path: SANDBOX_TARGET,
        source: SANDBOX_TARGET,
        url: SANDBOX_TARGET,
        dataUrl: htmlDataUrl
      }),
      'remote-chat',
      null
    )
    expect(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
  })

  it('resolves a sandbox download before it crosses the native bridge', async () => {
    render(<PreviewAttachment target={SANDBOX_TARGET} />)

    const download = await screen.findByRole('button', { name: 'Download' })
    await act(async () => {
      fireEvent.click(download)
    })

    expect(saveGatewayFile).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: SANDBOX_PATH,
      profile: 'ops',
      sessionId: 'remote-chat',
      suggestedName: 'eci-preview.html'
    })
  })

  it('does not probe native normalization for a repeated-backtick traversal alias', async () => {
    render(<PreviewAttachment target={'\x60\x60sandbox:/../../../etc/passwd'} />)

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
  })

  it('keeps one clean paired-backtick card on owner-checked Open and Download without a native probe', async () => {
    const wrapped = `\x60${SANDBOX_TARGET}\x60`
    render(<PreviewAttachment target={wrapped} />)

    const buttons = await screen.findAllByRole('button')
    const open = buttons.find(button => button.textContent !== 'Download')!
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    await act(async () => {
      fireEvent.click(open)
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    })

    expect.soft(normalizePreviewTarget).not.toHaveBeenCalled()
    expect.soft(notifyError).not.toHaveBeenCalled()
    expect.soft(openPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        path: SANDBOX_TARGET,
        source: SANDBOX_TARGET,
        url: SANDBOX_TARGET,
        dataUrl: htmlDataUrl
      }),
      'remote-chat',
      null
    )
    expect.soft(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
    expect.soft(saveGatewayFile).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: SANDBOX_PATH,
      profile: 'ops',
      sessionId: 'remote-chat',
      suggestedName: 'eci-preview.html'
    })
  })

  it.each([null, 'local-chat', 'unknown-chat'])(
    'refuses Open preview for session %s without a remote owner',
    async id => {
      $selectedStoredSessionId.set(id)
      render(<PreviewAttachment target={SANDBOX_TARGET} />)

      const open = await screen.findByRole('button', { name: 'Open preview' })
      await act(async () => {
        fireEvent.click(open)
      })

      expect(openPreview).not.toHaveBeenCalled()
      expect(notifyError).toHaveBeenCalled()
      expect(api).not.toHaveBeenCalled()
      expect(normalizePreviewTarget).not.toHaveBeenCalled()
    }
  )

  it.each([null, 'local-chat'])('refuses Download for session %s without a remote owner', async id => {
    $selectedStoredSessionId.set(id)
    render(<PreviewAttachment target={SANDBOX_TARGET} />)

    const download = await screen.findByRole('button', { name: 'Download' })
    await act(async () => {
      fireEvent.click(download)
    })

    expect(saveGatewayFile).not.toHaveBeenCalled()
    expect(notifyError).toHaveBeenCalled()
  })

  it('does not treat an ambient remote connection as the owner of an unknown session', async () => {
    $connection.set({ connectionId: 'box-a', mode: 'remote', profile: 'default' } as never)
    setApiRequestConnection('box-a')
    $selectedStoredSessionId.set('unknown-chat')
    render(<PreviewAttachment target={SANDBOX_TARGET} />)

    const download = await screen.findByRole('button', { name: 'Download' })
    await act(async () => {
      fireEvent.click(download)
    })

    expect(saveGatewayFile).not.toHaveBeenCalled()
    expect(notifyError).toHaveBeenCalled()
  })

  it('keeps the originating tile owner when a deferred read finishes after focus moves', async () => {
    const actualPreviewStore = await vi.importActual<typeof PreviewStore>('@/store/preview')

    actualPreviewStore.$previewTabs.set([])
    resetRealPreviewStore = () => actualPreviewStore.$previewTabs.set([])
    openPreview.mockImplementation(actualPreviewStore.openPreview)
    setSessionOwnerResolver(id => {
      if (id === 'A') {
        return { connectionId: 'box-a', profile: 'ops' }
      }

      return id === 'B' ? { connectionId: 'box-b', profile: 'ops' } : null
    })
    $selectedStoredSessionId.set('A')
    $activeSessionId.set('runtime-A')
    const { view } = makeTileView('A', 'runtime-A')
    const releaseRead = deferNextRead()

    render(
      <SessionViewProvider value={view}>
        <PreviewAttachment target={SANDBOX_TARGET} />
      </SessionViewProvider>
    )

    const open = await screen.findByRole('button', { name: 'Open preview' })

    act(() => {
      fireEvent.click(open)
    })
    await waitFor(() => {
      expect(api).toHaveBeenCalledWith({
        connectionId: 'box-a',
        path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=A`,
        profile: 'ops'
      })
    })
    expect(openPreview).not.toHaveBeenCalled()

    // The tile stays mounted and keeps its own atoms; only global focus moves.
    act(() => {
      $selectedStoredSessionId.set('B')
      $activeSessionId.set('runtime-B')
    })
    expect($focusedStoredSessionId.get()).toBe('B')

    await act(async () => {
      releaseRead()
      await Promise.resolve()
    })

    expect(openPreview).toHaveBeenCalledTimes(1)
    const previewA = openPreview.mock.calls[0]?.[0]

    expect(previewA).toMatchObject({
      path: SANDBOX_TARGET,
      source: SANDBOX_TARGET,
      url: SANDBOX_TARGET,
      dataUrl: htmlDataUrl
    })
    // Exercise the real store as well as observing the component boundary:
    // the old one-argument call stamps this tab with completion-time owner B.
    expect.soft(actualPreviewStore.$previewTabs.get().map(tab => tab.sessionId)).toEqual(['A'])
    expect(openPreview).toHaveBeenCalledWith(previewA, 'A', 'runtime-A')
  })

  it.each(['stored', 'runtime'] as const)(
    'ignores a deferred read when the tile %s identity changes',
    async identity => {
      setSessionOwnerResolver(id => (id === 'A' ? { connectionId: 'box-a', profile: 'ops' } : null))
      $selectedStoredSessionId.set('A')
      $activeSessionId.set('runtime-A')
      const { $runtimeId, $storedId, view } = makeTileView('A', 'runtime-A')
      const releaseRead = deferNextRead()

      render(
        <SessionViewProvider value={view}>
          <PreviewAttachment target={SANDBOX_TARGET} />
        </SessionViewProvider>
      )

      const open = await screen.findByRole('button', { name: 'Open preview' })

      act(() => {
        fireEvent.click(open)
      })
      await waitFor(() => expect(api).toHaveBeenCalledTimes(1))

      act(() => {
        if (identity === 'stored') {
          $storedId.set('B')
        } else {
          $runtimeId.set('runtime-B')
        }
      })
      await act(async () => {
        releaseRead()
        await Promise.resolve()
      })

      expect(openPreview).not.toHaveBeenCalled()
      expect(notifyError).not.toHaveBeenCalled()
    }
  )
})
