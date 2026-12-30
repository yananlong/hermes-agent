// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiRequestConnection, setSessionOwnerResolver } from '@/api/client'
import { $connection } from '@/store/session'

import { readDesktopFileDataUrl } from './desktop-fs'
import {
  downloadGatewayMediaFile,
  filePathFromMediaPath,
  gatewayImageProxyDataUrl,
  gatewayMediaDataUrl,
  isInlineMediaSrc,
  mediaExternalUrl,
  mediaGatewayStreamUrl,
  mediaPathFromMarkdownHref,
  resolveMediaDisplaySrc,
  resolveMediaPlaybackSrc,
  sandboxImagePathFromMarkdownHref
} from './media'

const OBFUSCATED_SANDBOX_MEDIA_TARGETS = [
  ['embedded tab', 'sand\tbox:/../clip.mp3'],
  ['embedded newline', 'sand\nbox:/../clip.mp3'],
  ['embedded null', 'sand\0box:/../clip.mp3'],
  ['ordinary space inside the scheme', 'sand box:/mnt/data/clip.mp3'],
  ['ordinary space before the colon', 'sandbox :/mnt/data/clip.mp3']
] as const

const BACKTICK_LAUNDERED_MEDIA_TARGET = '\x60\nsandbox:/mnt/data/notes.txt\x60'
const BACKTICK_LAUNDERED_CLIP = '\x60\nsandbox:/mnt/data/clip.mp3'
const JS_TRIM_UNICODE_WHITESPACE = [
  ['NBSP', '\u00a0'],
  ['BOM', '\ufeff'],
  ['ogham space', '\u1680'],
  ['en quad', '\u2000'],
  ['hair space', '\u200a'],
  ['line separator', '\u2028'],
  ['paragraph separator', '\u2029'],
  ['narrow NBSP', '\u202f'],
  ['medium mathematical space', '\u205f'],
  ['ideographic space', '\u3000']
] as const
const INVALID_BACKTICK_MEDIA_TARGETS = [
  ['control-laundered pair', BACKTICK_LAUNDERED_MEDIA_TARGET],
  ['repeated leading backticks', '\x60\x60sandbox:/../../../etc/passwd'],
  ['repeated paired backticks', '\x60\x60sandbox:/mnt/data/notes.txt\x60\x60'],
  ['unpaired leading backtick', '\x60sandbox:/mnt/data/notes.txt'],
  ['unpaired trailing backtick', 'sandbox:/mnt/data/notes.txt\x60'],
  ['embedded scheme backtick', 'sand\x60box:/mnt/data/notes.txt'],
  ['embedded path backtick', 'sandbox:/mnt/data/\x60notes.txt']
] as const

describe('sandbox markdown href control characters', () => {
  it('rejects the exact embedded-tab media href', () => {
    expect(mediaPathFromMarkdownHref('#media:sand%09box%3A%2F..%2Fpackage.json')).toBeNull()
  })

  it.each(OBFUSCATED_SANDBOX_MEDIA_TARGETS)('rejects an obfuscated media scheme with %s', (_label, target) => {
    expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(target)}`)).toBeNull()
  })

  it('rejects the exact backtick/control-laundered media target and clip', () => {
    expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(BACKTICK_LAUNDERED_MEDIA_TARGET)}`)).toBeNull()
    expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(BACKTICK_LAUNDERED_CLIP)}`)).toBeNull()
  })

  it.each(INVALID_BACKTICK_MEDIA_TARGETS)('rejects a backtick-obfuscated media target: %s', (_label, target) => {
    expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(target)}`)).toBeNull()
  })

  it('preserves one clean paired-backtick plain-file card and ordinary backtick paths', () => {
    const wrapped = '\x60sandbox:/mnt/data/notes.txt\x60'

    expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(wrapped)}`)).toBe(wrapped)
    for (const target of ['\x60notes.txt\x60', '\x60\x60notes.txt', '/tmp/\x60report final.txt']) {
      expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(target)}`)).toBe(target)
    }
  })

  it('preserves ordinary non-sandbox media paths containing tabs and spaces', () => {
    for (const target of ['sand\tbox', 'sand box', '/tmp/report\tfinal draft.mp3', '/tmp/sand box:notes.txt']) {
      expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(target)}`)).toBe(target)
    }
  })

  it.each([
    ['leading newline', '#media:%0Asandbox%3A%2Fmnt%2Fdata%2Fnotes.txt'],
    ['trailing newline', '#media:sandbox%3A%2Fmnt%2Fdata%2Fnotes.txt%0A'],
    ['leading tab', '#media:%09sandbox%3A%2Fmnt%2Fdata%2Fnotes.txt'],
    ['trailing carriage return', '#media:sandbox%3A%2Fmnt%2Fdata%2Fnotes.txt%0D']
  ])('rejects a plain-file alias with %s', (_label, href) => {
    expect(mediaPathFromMarkdownHref(href)).toBeNull()
  })

  it.each([
    ['leading newline', '#sandbox-image:%0Asandbox%3A%2Fmnt%2Fdata%2Fdiagram.png'],
    ['trailing newline', '#sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png%0A'],
    ['leading tab', '#sandbox-image:%09sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png'],
    ['trailing carriage return', '#sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png%0D']
  ])('rejects a sandbox image alias with %s', (_label, href) => {
    expect(sandboxImagePathFromMarkdownHref(href)).toBeNull()
  })

  it('keeps valid direct aliases and ordinary non-sandbox hrefs accepted', () => {
    expect(mediaPathFromMarkdownHref('#media:sandbox%3A%2Fmnt%2Fdata%2Fnotes.txt')).toBe('sandbox:/mnt/data/notes.txt')
    expect(mediaPathFromMarkdownHref('#media:%2Ftmp%2Fnotes.txt')).toBe('/tmp/notes.txt')
    expect(mediaPathFromMarkdownHref('#media:%20%20sandbox%3A%2Fmnt%2Fdata%2Fmy%20notes.txt%20%20')).toBe(
      '  sandbox:/mnt/data/my notes.txt  '
    )
    expect(sandboxImagePathFromMarkdownHref('#sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png')).toBe(
      'sandbox:/mnt/data/diagram.png'
    )
  })

  it.each(JS_TRIM_UNICODE_WHITESPACE)('rejects direct media and image aliases containing %s', (_label, char) => {
    for (const target of [
      `${char}sandbox:/mnt/data/notes.txt`,
      `sandbox:/mnt/data/notes.txt${char}`,
      `sand${char}box:/mnt/data/notes.txt`,
      `sandbox${char}:/mnt/data/notes.txt`
    ]) {
      expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(target)}`)).toBeNull()
    }

    for (const target of [
      `${char}sandbox:/mnt/data/diagram.png`,
      `sandbox:/mnt/data/diagram.png${char}`,
      `sand${char}box:/mnt/data/diagram.png`,
      `sandbox${char}:/mnt/data/diagram.png`
    ]) {
      expect(sandboxImagePathFromMarkdownHref(`#sandbox-image:${encodeURIComponent(target)}`)).toBeNull()
    }
  })

  it.each([
    ['NBSP', '\u00a0'],
    ['BOM', '\ufeff'],
    ['ideographic space', '\u3000']
  ])('rejects nested UTF-8 media and image encodings for %s', (_label, char) => {
    const once = encodeURIComponent(`${char}sandbox:/mnt/data/diagram.png`)
    const twice = encodeURIComponent(once)

    for (const encoded of [once, twice, encodeURIComponent(twice)]) {
      expect(mediaPathFromMarkdownHref(`#media:${encoded}`)).toBeNull()
      expect(sandboxImagePathFromMarkdownHref(`#sandbox-image:${encoded}`)).toBeNull()
    }
  })

  it.each([
    ['image', 'diagram.png'],
    ['audio', 'clip.mp3'],
    ['video', 'clip.mp4']
  ])('does not classify a clean wrapped sandbox %s as a plain file', (_label, name) => {
    const wrapped = `\x60sandbox:/mnt/data/${name}\x60`

    expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(wrapped)}`)).toBeNull()
  })

  it('accepts a clean wrapped image decoder without changing its once-decoded spelling', () => {
    const wrapped = '\x60sandbox:/mnt/data/diagram.png\x60'

    expect(sandboxImagePathFromMarkdownHref(`#sandbox-image:${encodeURIComponent(wrapped)}`)).toBe(wrapped)
  })

  it.each(JS_TRIM_UNICODE_WHITESPACE)('rejects encoded image path whitespace for %s', (_label, char) => {
    for (const target of [
      `sandbox:/mnt/data/${encodeURIComponent(char)}diagram.png`,
      `sandbox:/mnt/data/diagram.png${encodeURIComponent(char)}`
    ]) {
      expect(sandboxImagePathFromMarkdownHref(`#sandbox-image:${encodeURIComponent(target)}`)).toBeNull()
      expect(mediaPathFromMarkdownHref(`#media:${encodeURIComponent(target)}`)).toBeNull()
    }
  })
})

describe('filePathFromMediaPath', () => {
  it('passes through a plain path', () => {
    expect(filePathFromMediaPath('/home/u/.hermes/images/a.png')).toBe('/home/u/.hermes/images/a.png')
  })

  it('decodes a file:// URL with encoded characters', () => {
    expect(filePathFromMediaPath('file:///tmp/a%20b.png')).toBe('/tmp/a b.png')
  })

  // The URL's own `/C:/...` pathname opens nothing on Windows, and dropping a
  // UNC host named another file.
  it.each([
    ['file:///C:/Users/me/a%20b.png', 'C:\\Users\\me\\a b.png'],
    ['file://nas/share/a%20b.png', '\\\\nas\\share\\a b.png']
  ])('reads %s as the Windows path %s', (url, path) => {
    expect(filePathFromMediaPath(url)).toBe(path)
  })

  it.each(['file:///tmp/..%2f..%2fetc/a.png', 'file:///tmp/100%.png'])('keeps %s undecoded', url => {
    expect(filePathFromMediaPath(url)).toBe(url.slice('file://'.length))
  })
})

describe('mediaExternalUrl', () => {
  afterEach(() => {
    $connection.set(null)
  })

  it('passes through http(s) URLs untouched', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw', token: 't' } as never)
    expect(mediaExternalUrl('https://example.com/a.png')).toBe('https://example.com/a.png')
  })

  // Their bytes are in the URL itself, never a gateway path, so none of them gets a tokened link.
  it('passes through data: and blob: URLs untouched', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw', token: 'SECRET' } as never)

    for (const url of ['data:image/png;base64,AAAA', 'blob:https://app.example/3f1c']) {
      expect(mediaExternalUrl(url)).toBe(url)
    }
  })

  it('keeps file:// form in local mode', () => {
    $connection.set({ mode: 'local' } as never)
    expect(mediaExternalUrl('/tmp/a.png')).toBe('file:///tmp/a.png')
    expect(mediaExternalUrl('file:///tmp/a.png')).toBe('file:///tmp/a.png')
  })

  it('rewrites gateway-local paths to an authenticated download URL', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw', token: 's e/cret' } as never)
    expect(mediaExternalUrl('file:///tmp/a b.png')).toBe(
      'https://gw/api/files/download?path=%2Ftmp%2Fa%20b.png&token=s%20e%2Fcret'
    )
    expect(mediaExternalUrl('/tmp/a b.png')).toBe(
      'https://gw/api/files/download?path=%2Ftmp%2Fa%20b.png&token=s%20e%2Fcret'
    )
  })

  it('downloads a Windows gateway file URL by its native path', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw', token: 't' } as never)

    expect(new URL(mediaExternalUrl('file:///C:/Users/me/a%20b.png')).searchParams.get('path')).toBe(
      'C:\\Users\\me\\a b.png'
    )
    expect(new URL(mediaExternalUrl('file://nas/share/a.png')).searchParams.get('path')).toBe('\\\\nas\\share\\a.png')
  })

  // #93508 item 5: the browser-hosted Desktop's session token grants host shells. Its gateway files
  // save through the ticketed bridge, so no URL built here may carry that token.
  it('never puts the browser-hosted Desktop session token into a URL', () => {
    document.documentElement.dataset.hermesDesktopHost = 'browser'
    $connection.set({ mode: 'remote', baseUrl: 'http://127.0.0.1:9119', token: 'SECRET' } as never)

    try {
      for (const path of ['/home/me/report.pdf', 'file:///tmp/a.png', 'out/render.png']) {
        expect(mediaExternalUrl(path)).not.toContain('SECRET')
      }
    } finally {
      document.documentElement.removeAttribute('data-hermes-desktop-host')
    }
  })

  it('falls back to file:// when remote connection lacks a token', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw' } as never)
    expect(mediaExternalUrl('/tmp/a.png')).toBe('file:///tmp/a.png')
  })

  // #84361: the raw `file://${path}` concat broke on URL-structural
  // characters — `#`/`?` truncated the path at the fragment/query boundary
  // and a stray `%` made the main process's fileURLToPath throw.
  it('escapes URL-structural characters so the whole path survives the round trip', () => {
    $connection.set({ mode: 'local' } as never)

    const roundTrip = (fileUrl: string): string => {
      const parsed = new URL(fileUrl)

      return decodeURIComponent(parsed.pathname)
    }

    expect(mediaExternalUrl('/tmp/Report #2.pdf')).toBe('file:///tmp/Report %232.pdf')
    expect(mediaExternalUrl('/tmp/a?b.pdf')).toBe('file:///tmp/a%3Fb.pdf')
    expect(mediaExternalUrl('/tmp/100%.pdf')).toBe('file:///tmp/100%25.pdf')

    for (const path of ['/tmp/Report #2.pdf', '/tmp/a?b.pdf', '/tmp/100%.pdf', '/tmp/café.png']) {
      expect(roundTrip(mediaExternalUrl(path))).toBe(path)
    }
  })
})

describe('mediaGatewayStreamUrl', () => {
  afterEach(() => {
    $connection.set(null)
  })

  it('rewrites gateway-local media to the main-process remote stream proxy', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw', token: 's e/cret' } as never)

    for (const path of [
      '/tmp/a b.mp4',
      'file:///tmp/a%20b.mp4',
      'C:/Users/Alice/video.mp4',
      'file:///C:/Users/Alice/video%20clip.mp4',
      'file://nas/share/video%20clip.mp4'
    ]) {
      const url = new URL(mediaGatewayStreamUrl(path))
      expect(url.protocol).toBe('hermes-media:')
      expect(url.hostname).toBe('remote')
      expect.soft(decodeURIComponent(url.pathname.slice(1)), path).toBe(path)
    }
  })

  it('supports OAuth remotes with no renderer-visible token and scopes pool profiles', () => {
    $connection.set({ authMode: 'oauth', mode: 'remote', profile: 'voice reviewer', token: null } as never)
    expect(mediaGatewayStreamUrl('/tmp/a.mp4')).toBe('hermes-media://remote/%2Ftmp%2Fa.mp4?profile=voice%20reviewer')
  })

  it('pins remote streams to their registered connection and profile', () => {
    $connection.set({
      connectionId: 'studio-ssh',
      mode: 'remote',
      profile: 'voice reviewer',
      remoteKind: 'ssh'
    } as never)

    expect(mediaGatewayStreamUrl('/tmp/a.mp4')).toBe(
      'hermes-media://remote/%2Ftmp%2Fa.mp4?connectionId=studio-ssh&profile=voice%20reviewer'
    )
  })
})

describe('resolveMediaDisplaySrc', () => {
  const api = vi.fn(async ({ path }: { path: string }) => {
    if (path.startsWith('/api/fs/read-data-url?')) {
      return { dataUrl: 'data:image/png;base64,ZHVtbXk=' }
    }

    throw new Error(`unexpected path ${path}`)
  })

  beforeEach(() => {
    api.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    $connection.set(null)
  })

  it('recognizes inline image URLs', () => {
    expect(isInlineMediaSrc('https://example.com/a.png')).toBe(true)
    expect(isInlineMediaSrc('data:image/png;base64,ZHVtbXk=')).toBe(true)
    expect(isInlineMediaSrc('/Users/me/a.png')).toBe(false)
  })

  it('leaves web, data, and relative markdown image sources unchanged', async () => {
    vi.stubGlobal('window', { hermesDesktop: { api } })
    $connection.set({ mode: 'remote', profile: 'remote-work' } as never)

    await expect(resolveMediaDisplaySrc('https://example.com/a.png')).resolves.toBe('https://example.com/a.png')
    await expect(resolveMediaDisplaySrc('data:image/png;base64,ZHVtbXk=')).resolves.toBe(
      'data:image/png;base64,ZHVtbXk='
    )
    await expect(resolveMediaDisplaySrc('images/a.png')).resolves.toBe('images/a.png')
    await expect(resolveMediaDisplaySrc('./images/a.png')).resolves.toBe('./images/a.png')
    await expect(resolveMediaDisplaySrc('../images/a.png')).resolves.toBe('../images/a.png')
    expect(api).not.toHaveBeenCalled()
  })

  it('reads remote gateway-local file paths through the desktop fs bridge', async () => {
    vi.stubGlobal('window', { hermesDesktop: { api } })
    $connection.set({ mode: 'remote', profile: 'remote-work' } as never)

    await expect(resolveMediaDisplaySrc('/Users/me/project/a b.png')).resolves.toBe('data:image/png;base64,ZHVtbXk=')
    expect(api).toHaveBeenCalledWith({
      path: '/api/fs/read-data-url?path=%2FUsers%2Fme%2Fproject%2Fa%20b.png',
      profile: 'remote-work'
    })
  })

  it('reads local desktop file paths from the local desktop shell', async () => {
    const readFileDataUrl = vi.fn(async () => 'data:image/png;base64,bG9jYWw=')

    vi.stubGlobal('window', { hermesDesktop: { readFileDataUrl } })
    $connection.set({ mode: 'local' } as never)

    await expect(resolveMediaDisplaySrc('file:///Users/me/project/a%20b.png')).resolves.toBe(
      'data:image/png;base64,bG9jYWw='
    )
    expect(readFileDataUrl).toHaveBeenCalledWith('/Users/me/project/a b.png')
  })

  it('reads Windows file URLs from the local desktop shell by their native path', async () => {
    const readFileDataUrl = vi.fn(async () => 'data:image/png;base64,bG9jYWw=')

    vi.stubGlobal('window', { hermesDesktop: { readFileDataUrl } })
    $connection.set({ mode: 'local' } as never)

    await resolveMediaDisplaySrc('file:///C:/Users/me/a%20b.png')
    await resolveMediaDisplaySrc('file://nas/share/a.png')
    expect(readFileDataUrl.mock.calls).toEqual([['C:\\Users\\me\\a b.png'], ['\\\\nas\\share\\a.png']])
  })

  it('reads an owner-pinned Windows file URL through the gateway by its native path', async () => {
    vi.stubGlobal('window', { hermesDesktop: { api } })
    $connection.set({ mode: 'remote' } as never)

    await resolveMediaDisplaySrc('file:///C:/Users/me/a%20b.png', { connectionId: 'win-gw', profile: 'work' })
    expect(api).toHaveBeenCalledWith({
      connectionId: 'win-gw',
      path: `/api/fs/read-data-url?path=${encodeURIComponent('C:\\Users\\me\\a b.png')}`,
      profile: 'work'
    })
  })
})

describe('resolveMediaPlaybackSrc', () => {
  afterEach(() => {
    setSessionOwnerResolver(null)
    vi.unstubAllGlobals()
    $connection.set(null)
  })

  it('keeps a remote HTTPS video URL unchanged', async () => {
    vi.stubGlobal('window', { hermesDesktop: { api: vi.fn() } })
    $connection.set({ mode: 'remote', baseUrl: 'https://gateway.test', token: 'secret' } as never)

    await expect(resolveMediaPlaybackSrc('https://cdn.example.com/render.mp4')).resolves.toBe(
      'https://cdn.example.com/render.mp4'
    )
  })

  it('routes OAuth gateway-local video through the authenticated main-process proxy', async () => {
    vi.stubGlobal('window', { hermesDesktop: { api: vi.fn() } })
    $connection.set({ authMode: 'oauth', mode: 'remote', profile: 'default', token: null } as never)

    await expect(resolveMediaPlaybackSrc('/root/outputs/render.mp4')).resolves.toBe(
      'hermes-media://remote/%2Froot%2Foutputs%2Frender.mp4?profile=default'
    )
  })

  it('uses the Electron streaming protocol for local desktop video', async () => {
    vi.stubGlobal('window', { hermesDesktop: { api: vi.fn() } })
    $connection.set({ mode: 'local' } as never)

    await expect(resolveMediaPlaybackSrc('C:\\renders\\demo.mp4')).resolves.toBe(
      'hermes-media://stream/C%3A%5Crenders%5Cdemo.mp4'
    )
    await expect(resolveMediaPlaybackSrc('file:///C:/renders/demo.mp4')).resolves.toBe(
      'hermes-media://stream/C%3A%5Crenders%5Cdemo.mp4'
    )
  })

  it('routes Electron playback by explicit owner or session scope instead of the foreground connection', async () => {
    vi.stubGlobal('window', { hermesDesktop: {} })
    $connection.set({ connectionId: 'local', mode: 'local', profile: 'work' } as never)

    await expect(
      resolveMediaPlaybackSrc('/home/user/clip.mp4', { connectionId: 'vps', profile: 'default' })
    ).resolves.toBe('hermes-media://remote/%2Fhome%2Fuser%2Fclip.mp4?connectionId=vps&profile=default')

    await expect(resolveMediaPlaybackSrc('/home/user/clip.mp4', { connectionId: 'vps' })).resolves.toBe(
      'hermes-media://remote/%2Fhome%2Fuser%2Fclip.mp4?connectionId=vps'
    )

    setSessionOwnerResolver(id => (id === 'sess-vps' ? { connectionId: 'vps', profile: 'research' } : null))
    await expect(resolveMediaPlaybackSrc('/home/user/clip.mp4', undefined, 'sess-vps')).resolves.toBe(
      'hermes-media://remote/%2Fhome%2Fuser%2Fclip.mp4?connectionId=vps&profile=research'
    )

    $connection.set({ connectionId: 'vps', mode: 'remote', profile: 'default' } as never)
    await expect(resolveMediaPlaybackSrc('/tmp/local.mp4', { connectionId: 'local', profile: 'work' })).resolves.toBe(
      'hermes-media://remote/%2Ftmp%2Flocal.mp4?connectionId=local&profile=work'
    )
  })

  it('names the owning session on Electron playback of a session-relative clip (#167008)', async () => {
    vi.stubGlobal('window', { hermesDesktop: {} })
    $connection.set({ connectionId: 'vps', mode: 'remote', profile: 'default' } as never)
    setSessionOwnerResolver(id => (id === 'sess-phone' ? { connectionId: 'vps', profile: 'work' } : null))

    await expect(resolveMediaPlaybackSrc('attachments/voice.m4a', undefined, 'sess-phone')).resolves.toBe(
      'hermes-media://remote/attachments%2Fvoice.m4a?connectionId=vps&profile=work&sessionId=sess-phone'
    )
  })

  it('lets main resolve a local owner, which may follow a profile SSH or URL override, on an untagged remote primary', async () => {
    vi.stubGlobal('window', { hermesDesktop: {} })
    $connection.set({ authMode: 'oauth', mode: 'remote', profile: 'default' } as never)
    setSessionOwnerResolver(id => (id === 'sess-local' ? { connectionId: 'local', profile: 'laptop' } : null))

    const ownerResolved = 'hermes-media://remote/%2Ftmp%2Fclip.mp4?connectionId=local&profile=laptop'

    await expect(
      resolveMediaPlaybackSrc('/tmp/clip.mp4', { connectionId: 'local', profile: 'laptop' }, 'sess-local')
    ).resolves.toBe(ownerResolved)

    await expect(resolveMediaPlaybackSrc('/tmp/clip.mp4', undefined, 'sess-local')).resolves.toBe(ownerResolved)

    setSessionOwnerResolver(id => (id === 'sess-local' ? 'laptop' : null))
    await expect(
      resolveMediaPlaybackSrc('/tmp/clip.mp4', { connectionId: 'local', profile: 'laptop' }, 'sess-local')
    ).resolves.toBe(ownerResolved)
  })

})

describe('resolveMediaPlaybackSrc embedded scheme obfuscation', () => {
  afterEach(() => {
    setSessionOwnerResolver(null)
    vi.unstubAllGlobals()
    $connection.set(null)
  })

  it.each(OBFUSCATED_SANDBOX_MEDIA_TARGETS)(
    'rejects %s before any ambient stream, token, API or native route',
    async (_label, target) => {
      const api = vi.fn()
      const getGatewayFileStreamUrl = vi.fn(async () => 'hermes-media://remote/ambient')
      const normalizePreviewTarget = vi.fn()
      const readFileDataUrl = vi.fn()
      const readFileText = vi.fn()
      vi.stubGlobal('window', {
        hermesDesktop: { api, getGatewayFileStreamUrl, normalizePreviewTarget, readFileDataUrl, readFileText }
      })
      $connection.set({
        connectionId: 'box-a',
        baseUrl: 'https://ambient.test',
        mode: 'remote',
        profile: 'default',
        token: 'ambient-secret'
      } as never)

      const pending = resolveMediaPlaybackSrc(target)

      // Observe the current native call first so RED records the actual bypass.
      expect(getGatewayFileStreamUrl).not.toHaveBeenCalled()
      await expect(pending).rejects.toThrow(/sandbox/i)
      expect(api).not.toHaveBeenCalled()
      expect(normalizePreviewTarget).not.toHaveBeenCalled()
      expect(readFileDataUrl).not.toHaveBeenCalled()
      expect(readFileText).not.toHaveBeenCalled()
    }
  )
})

describe('resolveMediaPlaybackSrc backtick laundering', () => {
  afterEach(() => {
    setSessionOwnerResolver(null)
    vi.unstubAllGlobals()
    $connection.set(null)
  })

  it('rejects the exact backtick/control-laundered clip instead of returning an ambient stream URL', async () => {
    const api = vi.fn()
    const normalizePreviewTarget = vi.fn()
    const readFileDataUrl = vi.fn()
    const readFileText = vi.fn()
    vi.stubGlobal('window', { hermesDesktop: { api, normalizePreviewTarget, readFileDataUrl, readFileText } })
    $connection.set({
      connectionId: 'box-a',
      baseUrl: 'https://ambient.test',
      mode: 'remote',
      profile: 'default',
      token: 'ambient-secret'
    } as never)

    const outcome = await resolveMediaPlaybackSrc(BACKTICK_LAUNDERED_CLIP).then(
      value => ({ status: 'fulfilled' as const, value }),
      error => ({ status: 'rejected' as const, error })
    )

    expect(api).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(outcome.status === 'fulfilled' ? outcome.value : null).toBeNull()
    expect(outcome.status).toBe('rejected')
  })
})

describe('gatewayMediaDataUrl', () => {
  const api = vi.fn(async ({ path }: { path: string }) => {
    if (path.startsWith('/api/fs/read-data-url?')) {
      return { dataUrl: 'data:image/png;base64,ZHVtbXk=' }
    }

    throw new Error(`unexpected path ${path}`)
  })

  beforeEach(() => {
    api.mockClear()
    vi.stubGlobal('window', { hermesDesktop: { api } })
    $connection.set({ mode: 'remote' } as never)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    $connection.set(null)
  })

  it('reads gateway media through the desktop fs bridge instead of /api/media roots', async () => {
    const url = await gatewayMediaDataUrl('/home/u/.hermes/skills/demo/images/a b.png')

    expect(url).toBe('data:image/png;base64,ZHVtbXk=')
    expect(api).toHaveBeenCalledWith({
      path: '/api/fs/read-data-url?path=%2Fhome%2Fu%2F.hermes%2Fskills%2Fdemo%2Fimages%2Fa%20b.png'
    })
  })
})

describe('gatewayImageProxyDataUrl (#74564)', () => {
  const api = vi.fn(async ({ path }: { path: string }) => {
    if (path.startsWith('/api/media/proxy?')) {
      return { dataUrl: 'data:image/png;base64,cGRveGllZA==' }
    }

    throw new Error(`unexpected path ${path}`)
  })

  beforeEach(() => {
    api.mockClear()
    vi.stubGlobal('window', { hermesDesktop: { api } })
    $connection.set({ mode: 'remote' } as never)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    $connection.set(null)
  })

  it('fetches a client-unreachable CDN image through the gateway proxy', async () => {
    const url = 'https://v3.fal.media/media/abc123?x=1'

    await expect(gatewayImageProxyDataUrl(url)).resolves.toBe('data:image/png;base64,cGRveGllZA==')
    expect(api).toHaveBeenCalledWith({ path: `/api/media/proxy?url=${encodeURIComponent(url)}` })
  })

  it('pins the request to the owner connection and profile when given', async () => {
    await gatewayImageProxyDataUrl('https://fal.run/img.png', {
      connectionId: 'studio-ssh',
      profile: 'voice reviewer'
    })

    expect(api).toHaveBeenCalledWith({
      connectionId: 'studio-ssh',
      path: '/api/media/proxy?url=https%3A%2F%2Ffal.run%2Fimg.png',
      profile: 'voice reviewer'
    })
  })

  it('returns an empty string for non-http sources and proxy failures', async () => {
    await expect(gatewayImageProxyDataUrl('data:image/png;base64,aGk=')).resolves.toBe('')
    await expect(gatewayImageProxyDataUrl('/local/file.png')).resolves.toBe('')
    expect(api).not.toHaveBeenCalled()

    api.mockRejectedValueOnce(new Error('403 Image host not allowed'))
    await expect(gatewayImageProxyDataUrl('https://fal.media/x.png')).resolves.toBe('')
  })
})

describe('downloadGatewayMediaFile', () => {
  const saveGatewayFile = vi.fn(async () => ({ path: '/Users/me/Downloads/report.md', saved: true }))

  beforeEach(() => {
    saveGatewayFile.mockClear()
    vi.stubGlobal('window', { hermesDesktop: { saveGatewayFile } })
    $connection.set({ connectionId: 'work-ssh', mode: 'remote', profile: 'docker-gw' } as never)
    setApiRequestConnection('work-ssh')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    $connection.set(null)
    setApiRequestConnection(null)
    setSessionOwnerResolver(null)
  })

  it('downloads gateway files through the native desktop save bridge', async () => {
    await expect(downloadGatewayMediaFile('file:///Users/me/project/a%20b.md')).resolves.toEqual({
      path: '/Users/me/Downloads/report.md',
      saved: true
    })

    expect(saveGatewayFile).toHaveBeenCalledWith({
      connectionId: 'work-ssh',
      path: 'file:///Users/me/project/a%20b.md',
      profile: 'docker-gw',
      suggestedName: 'a b.md'
    })
  })

  it('rejects when the desktop bridge is unavailable', async () => {
    vi.stubGlobal('window', { hermesDesktop: {} })

    await expect(downloadGatewayMediaFile('/Users/me/project/report.md')).rejects.toThrow(
      'Desktop file download bridge'
    )
  })

  describe('a chat file card (session id, no pinned profile)', () => {
    afterEach(() => setSessionOwnerResolver(null))

    it("sends the session id to the profile and connection that own the chat, not the window's", async () => {
      // The gateway looks session_id up in the profile the request names, so a session id travels with its owner.
      setSessionOwnerResolver(id => (id === 'sess-other' ? { connectionId: 'home-ssh', profile: 'research' } : null))

      await downloadGatewayMediaFile('/srv/out/report.zip', { sessionId: 'sess-other' })

      expect(saveGatewayFile).toHaveBeenCalledWith({
        connectionId: 'home-ssh',
        path: '/srv/out/report.zip',
        profile: 'research',
        sessionId: 'sess-other',
        suggestedName: 'report.zip'
      })
    })

    it("keeps the window's profile when the session owner is unknown", async () => {
      setSessionOwnerResolver(() => null)

      await downloadGatewayMediaFile('/srv/out/report.zip', { sessionId: 'runtime-1' })

      expect(saveGatewayFile).toHaveBeenCalledWith({
        connectionId: 'work-ssh',
        path: '/srv/out/report.zip',
        profile: 'docker-gw',
        sessionId: 'runtime-1',
        suggestedName: 'report.zip'
      })
    })

    it('keeps a caller-pinned profile with its session id', async () => {
      setSessionOwnerResolver(() => 'research')

      await downloadGatewayMediaFile('/srv/out/report.zip', { profile: 'artifacts', sessionId: 'sess-a' })

      expect(saveGatewayFile).toHaveBeenCalledWith({
        connectionId: 'work-ssh',
        path: '/srv/out/report.zip',
        profile: 'artifacts',
        sessionId: 'sess-a',
        suggestedName: 'report.zip'
      })
    })
  })

  describe('sandbox aliases', () => {
    afterEach(() => setSessionOwnerResolver(null))

    it('rejects a backtick/control-laundered alias before an ambient save', async () => {
      setSessionOwnerResolver(() => null)

      const outcome = await downloadGatewayMediaFile(BACKTICK_LAUNDERED_MEDIA_TARGET, {
        sessionId: 'unknown-chat'
      }).then(
        value => ({ status: 'fulfilled' as const, value }),
        error => ({ status: 'rejected' as const, error })
      )

      expect(saveGatewayFile).not.toHaveBeenCalled()
      expect(outcome).toMatchObject({ status: 'rejected' })
    })

    it('fails closed for one valid paired-backtick wrapper with an unknown session', async () => {
      const wrapped = '\x60sandbox:/mnt/data/eci-preview.html\x60'
      setSessionOwnerResolver(() => null)
      $connection.set({ connectionId: 'box-a', mode: 'remote', profile: 'default' } as never)
      setApiRequestConnection('box-a')

      const outcome = await downloadGatewayMediaFile(wrapped, { sessionId: 'unknown-chat' }).then(
        value => ({ status: 'fulfilled' as const, value }),
        error => ({ status: 'rejected' as const, error })
      )

      expect(saveGatewayFile).not.toHaveBeenCalled()
      expect(outcome).toMatchObject({ status: 'rejected' })
    })

    it('does not treat an explicit ambient owner as proof for an unknown session', async () => {
      setSessionOwnerResolver(() => null)

      await expect(
        downloadGatewayMediaFile('sandbox:/mnt/data/eci-preview.html', {
          owner: { connectionId: 'work-ssh', profile: 'docker-gw' },
          sessionId: 'unknown-chat'
        })
      ).rejects.toThrow('remote owning session')
      expect(saveGatewayFile).not.toHaveBeenCalled()
    })

    it('saves through the independently resolved profile-only owner, not a conflicting ambient owner', async () => {
      setSessionOwnerResolver(id => (id === 'ambient-chat' ? { profile: 'ops' } : null))

      await downloadGatewayMediaFile('sandbox:/mnt/data/eci-preview.html', {
        owner: { connectionId: 'work-ssh', profile: 'docker-gw' },
        sessionId: 'ambient-chat'
      })

      expect(saveGatewayFile).toHaveBeenCalledWith({
        connectionId: 'work-ssh',
        path: '/mnt/data/eci-preview.html',
        profile: 'ops',
        sessionId: 'ambient-chat',
        suggestedName: 'eci-preview.html'
      })
    })

    it('keeps a profile-only read and save untagged when the API request connection is omitted', async () => {
      const dataUrl = 'data:image/png;base64,c2FuZGJveA=='
      const api = vi.fn(async () => ({ dataUrl }))
      vi.stubGlobal('window', { hermesDesktop: { api, saveGatewayFile } })
      $connection.set({ connectionId: 'window-a', mode: 'remote', profile: 'default' } as never)
      setApiRequestConnection(null)
      setSessionOwnerResolver(id => (id === 'legacy-chat' ? { profile: 'ops' } : null))
      const target = 'sandbox:/mnt/data/diagram.png'

      await expect(readDesktopFileDataUrl(target, { sessionId: 'legacy-chat' })).resolves.toBe(dataUrl)
      await downloadGatewayMediaFile(target, { sessionId: 'legacy-chat' })

      expect(api).toHaveBeenCalledWith({
        path: `/api/fs/read-data-url?path=${encodeURIComponent('/mnt/data/diagram.png')}&session_id=legacy-chat`,
        profile: 'ops'
      })
      expect(saveGatewayFile).toHaveBeenCalledWith({
        path: '/mnt/data/diagram.png',
        profile: 'ops',
        sessionId: 'legacy-chat',
        suggestedName: 'diagram.png'
      })
    })

    it('uses the same effective API connection for a profile-only read and save when the window differs', async () => {
      const dataUrl = 'data:image/png;base64,c2FuZGJveA=='
      const api = vi.fn(async ({ path }: { path: string }) => {
        if (path.startsWith('/api/fs/read-data-url?')) {
          return { dataUrl }
        }

        throw new Error(`unexpected path ${path}`)
      })
      vi.stubGlobal('window', { hermesDesktop: { api, saveGatewayFile } })
      $connection.set({ connectionId: 'window-a', mode: 'remote', profile: 'default' } as never)
      setApiRequestConnection('api-b')
      setSessionOwnerResolver(id => (id === 'padded-chat' ? { connectionId: 'api-b', profile: 'ops' } : null))
      const target = 'sandbox:/mnt/data/diagram.png'

      await expect(readDesktopFileDataUrl(target, { sessionId: '  padded-chat  ' })).resolves.toBe(dataUrl)
      await downloadGatewayMediaFile(target, { sessionId: '  padded-chat  ' })

      expect(api).toHaveBeenCalledWith({
        connectionId: 'api-b',
        path: `/api/fs/read-data-url?path=${encodeURIComponent('/mnt/data/diagram.png')}&session_id=padded-chat`,
        profile: 'ops'
      })
      expect(saveGatewayFile).toHaveBeenCalledWith({
        connectionId: 'api-b',
        path: '/mnt/data/diagram.png',
        profile: 'ops',
        sessionId: 'padded-chat',
        suggestedName: 'diagram.png'
      })
    })

    it('refuses an independently resolved local owner on a remote-primary window', async () => {
      const api = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,c2FuZGJveA==' }))
      vi.stubGlobal('window', { hermesDesktop: { api, saveGatewayFile } })
      $connection.set({ connectionId: 'window-a', mode: 'remote', profile: 'default' } as never)
      setApiRequestConnection('local')
      setSessionOwnerResolver(id => (id === 'local-chat' ? { connectionId: 'local', profile: 'ops' } : null))
      const target = 'sandbox:/mnt/data/diagram.png'

      await expect(readDesktopFileDataUrl(target, { sessionId: 'local-chat' })).rejects.toThrow('remote owning session')
      await expect(downloadGatewayMediaFile(target, { sessionId: 'local-chat' })).rejects.toThrow(
        'remote owning session'
      )
      expect(api).not.toHaveBeenCalled()
      expect(saveGatewayFile).not.toHaveBeenCalled()
    })

    it('uses the same trimmed session and resolved owner for validation and save', async () => {
      setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))

      await downloadGatewayMediaFile('sandbox:/mnt/data/eci-preview.html', { sessionId: '  remote-chat  ' })

      expect(saveGatewayFile).toHaveBeenCalledWith({
        connectionId: 'box-b',
        path: '/mnt/data/eci-preview.html',
        profile: 'ops',
        sessionId: 'remote-chat',
        suggestedName: 'eci-preview.html'
      })
    })

    it('refuses an explicit local owner even when session resolution names a remote', async () => {
      setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))

      await expect(
        downloadGatewayMediaFile('sandbox:/mnt/data/eci-preview.html', {
          owner: { connectionId: 'local', profile: 'ops' },
          sessionId: 'remote-chat'
        })
      ).rejects.toThrow('remote owning session')
      expect(saveGatewayFile).not.toHaveBeenCalled()
    })
  })
})
