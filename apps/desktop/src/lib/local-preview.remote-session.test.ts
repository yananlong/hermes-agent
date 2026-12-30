// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiRequestConnection, setSessionOwnerResolver } from '@/api/client'
import { $connection } from '@/store/session'

import { normalizeOrLocalPreviewTarget, prepareRemoteHtmlTarget } from './local-preview'

const SANDBOX_TARGET = 'sandbox:/mnt/data/eci-preview.html'
const SANDBOX_PATH = '/mnt/data/eci-preview.html'
const htmlDataUrl = `data:text/html;base64,${btoa('<h1>remote</h1>')}`

const api = vi.fn(async ({ path }: { path: string }): Promise<unknown> => {
  if (path.startsWith('/api/fs/read-data-url?')) {
    return { dataUrl: htmlDataUrl }
  }

  throw new Error(`unexpected path ${path}`)
})

const normalizePreviewTarget = vi.fn(async (rawTarget: string) => ({
  kind: 'file' as const,
  label: rawTarget.split('/').filter(Boolean).pop() || rawTarget,
  path: rawTarget,
  previewKind: 'missing' as const,
  source: rawTarget,
  url: `file://${rawTarget}`
}))
const readFileText = vi.fn(async () => {
  throw new Error('local disk must not serve a sandbox alias')
})
const readFileDataUrl = vi.fn(async () => {
  throw new Error('local disk must not serve a sandbox alias')
})

const previousDesktop = window.hermesDesktop

describe('sandbox previews with a remote-owned session scope', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete document.documentElement.dataset.hermesDesktopHost
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    window.hermesDesktop = { api, normalizePreviewTarget, readFileDataUrl, readFileText } as never
  })

  afterEach(() => {
    $connection.set(null)
    setApiRequestConnection(null)
    setSessionOwnerResolver(null)
    delete document.documentElement.dataset.hermesDesktopHost
    window.hermesDesktop = previousDesktop
  })

  it('resolves the alias only through its remote owning session', async () => {
    const preview = await normalizeOrLocalPreviewTarget(SANDBOX_TARGET, '/remote/work', {
      sessionId: 'remote-chat'
    })

    expect(preview).toMatchObject({
      path: SANDBOX_TARGET,
      source: SANDBOX_TARGET,
      url: SANDBOX_TARGET,
      dataUrl: htmlDataUrl
    })
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
  })

  it('keeps a backtick-wrapped direct alias on the owner-checked route', async () => {
    const preview = await normalizeOrLocalPreviewTarget(`\`${SANDBOX_TARGET}\``, '/remote/work', {
      sessionId: 'remote-chat'
    })

    expect(preview).toMatchObject({ path: SANDBOX_TARGET, dataUrl: htmlDataUrl })
    expect(api).toHaveBeenCalledTimes(1)
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it.each([
    ['leading newline', `\n${SANDBOX_TARGET}`],
    ['trailing newline', `${SANDBOX_TARGET}\n`],
    ['leading tab', `\t${SANDBOX_TARGET}`],
    ['trailing carriage return', `${SANDBOX_TARGET}\r`],
    ['leading null', `\u0000${SANDBOX_TARGET}`],
    ['trailing delete', `${SANDBOX_TARGET}\u007f`],
    ['leading newline outside backticks', `\n\`${SANDBOX_TARGET}\``],
    ['trailing newline outside backticks', `\`${SANDBOX_TARGET}\`\n`],
    ['embedded tab', 'sand\tbox:/mnt/data/notes.txt'],
    ['embedded newline', 'sand\nbox:/mnt/data/notes.txt'],
    ['embedded null', 'sand\0box:/mnt/data/notes.txt'],
    ['ordinary space inside the scheme', 'sand box:/mnt/data/notes.txt'],
    ['ordinary space before the colon', 'sandbox :/mnt/data/notes.txt']
  ])('rejects %s with zero API or native calls', async (_label, target) => {
    await expect(
      normalizeOrLocalPreviewTarget(target, '/remote/work', { sessionId: 'remote-chat' })
    ).resolves.toBeNull()

    expect(api).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it.each([
    ['control-laundered pair', '\x60\nsandbox:/mnt/data/notes.txt\x60'],
    ['repeated leading backticks', '\x60\x60sandbox:/../../../etc/passwd'],
    ['repeated paired backticks', '\x60\x60sandbox:/mnt/data/notes.txt\x60\x60'],
    ['unpaired leading backtick', '\x60sandbox:/mnt/data/notes.txt'],
    ['unpaired trailing backtick', 'sandbox:/mnt/data/notes.txt\x60'],
    ['embedded scheme backtick', 'sand\x60box:/mnt/data/notes.txt'],
    ['embedded path backtick', 'sandbox:/mnt/data/\x60notes.txt']
  ])('rejects a backtick-obfuscated target with zero API or native calls: %s', async (_label, target) => {
    const preview = await normalizeOrLocalPreviewTarget(target, '/remote/work', { sessionId: 'remote-chat' })

    expect(api).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(preview).toBeNull()
  })

  it('uses the same trimmed session during enrichment on a local-primary window', async () => {
    const preview = await normalizeOrLocalPreviewTarget(SANDBOX_TARGET, '/remote/work', {
      sessionId: '  remote-chat  '
    })

    expect(preview).toMatchObject({ dataUrl: htmlDataUrl })
    expect(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it.each([undefined, { sessionId: 'local-chat' }, { sessionId: 'unknown-chat' }])(
    'fails closed for sandbox scope %s without a local or sessionless read',
    async scope => {
      const preview = await normalizeOrLocalPreviewTarget(SANDBOX_TARGET, '/remote/work', scope)

      expect(preview).toBeNull()
      expect(normalizePreviewTarget).not.toHaveBeenCalled()
      expect(readFileText).not.toHaveBeenCalled()
      expect(readFileDataUrl).not.toHaveBeenCalled()
      expect(api).not.toHaveBeenCalled()
    }
  )

  it('fails closed for an unknown owner even when the primary connection is remote', async () => {
    $connection.set({ connectionId: 'box-a', mode: 'remote', profile: 'default' } as never)
    setApiRequestConnection('box-a')

    const preview = await normalizeOrLocalPreviewTarget(SANDBOX_TARGET, undefined, { sessionId: 'unknown-chat' })

    expect(preview).toBeNull()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it('keeps sandbox reads on the owner resolved for each session', async () => {
    setSessionOwnerResolver(id => {
      if (id === 'remote-chat') {
        return { connectionId: 'box-b', profile: 'ops' }
      }
      if (id === 'other-chat') {
        return { connectionId: 'box-c', profile: 'other' }
      }
      return null
    })

    await normalizeOrLocalPreviewTarget(SANDBOX_TARGET, undefined, { sessionId: 'remote-chat' })
    await normalizeOrLocalPreviewTarget(SANDBOX_TARGET, undefined, { sessionId: 'other-chat' })

    expect(api).toHaveBeenNthCalledWith(1, {
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
    expect(api).toHaveBeenNthCalledWith(2, {
      connectionId: 'box-c',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=other-chat`,
      profile: 'other'
    })
  })

  it.each(['sandbox:/mnt/data/../secret', 'sandbox://host/share/secret'])(
    'does not resolve unsafe sandbox target %s even with a remote session',
    async target => {
      await expect(normalizeOrLocalPreviewTarget(target, undefined, { sessionId: 'remote-chat' })).resolves.toBeNull()
      expect(api).not.toHaveBeenCalled()
      expect(normalizePreviewTarget).not.toHaveBeenCalled()
    }
  )

  it('does not let direct HTML preparation bypass the sandbox owner check', async () => {
    const prepared = await prepareRemoteHtmlTarget(
      {
        kind: 'file',
        label: 'eci-preview.html',
        path: SANDBOX_TARGET,
        previewKind: 'html',
        source: SANDBOX_TARGET,
        url: SANDBOX_TARGET
      },
      { sessionId: 'local-chat' }
    )

    expect(prepared.transient).toBe(true)
    expect(prepared.dataUrl).toBeUndefined()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
  })
})
