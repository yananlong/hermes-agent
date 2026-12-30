import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiRequestConnection, setSessionOwnerResolver } from '@/api/client'
import { mediaPathFromMarkdownHref, resolveMediaDisplaySrc, resolveMediaPlaybackSrc } from '@/lib/media'
import { $connection, $selectedStoredSessionId } from '@/store/session'

import { MarkdownTextContent, MessageTextContent } from './markdown-text'

// Regression coverage: an ordinary Markdown image `![alt](sandbox:/abs/path.png)`
// must render inline through the SAME owner-aware remote filesystem boundary as
// the HTML sandbox preview fix. The raw alias stays the identity until the
// shared desktop-fs facade resolves it against a nonempty session id and a
// resolved remote owning connection/profile. Local Electron reads, local
// normalization, cwd joining, ambient wrong owners and sessionless fallbacks
// are all forbidden; foreign/previewOnly surfaces, raw HTML sandbox URLs,
// hand-authored internal links and unsafe targets stay inert.

const SANDBOX_ALIAS = 'sandbox:/mnt/data/diagram.png'
const SANDBOX_PATH = '/mnt/data/diagram.png'
const WRAPPED_SANDBOX_ALIAS = `\x60${SANDBOX_ALIAS}\x60`
const WRAPPED_SANDBOX_IMAGE_HREF = `#sandbox-image:${encodeURIComponent(WRAPPED_SANDBOX_ALIAS)}`
const LITERAL_WRAPPED_SANDBOX_IMAGE_HREF = `#sandbox-image:${WRAPPED_SANDBOX_ALIAS}`
const IMAGE_DATA_URL = 'data:image/png;base64,c2FuZGJveC1pbWFnZQ=='

const api = vi.fn(async ({ path }: { path: string }): Promise<unknown> => {
  if (path.startsWith('/api/fs/read-data-url?')) {
    return { dataUrl: IMAGE_DATA_URL }
  }

  throw new Error(`unexpected path ${path}`)
})

// Electron main stats THIS computer's disk: it must never serve an agent-host
// sandbox alias, so these bridges fail the test if a local read is attempted.
const readFileDataUrl = vi.fn(async () => {
  throw new Error('local disk must not serve a sandbox alias')
})
const readFileText = vi.fn(async () => {
  throw new Error('local disk must not serve a sandbox alias')
})
const normalizePreviewTarget = vi.fn(async (rawTarget: string) => ({
  kind: 'file' as const,
  label: rawTarget.split('/').filter(Boolean).pop() || rawTarget,
  path: rawTarget,
  previewKind: 'missing' as const,
  source: rawTarget,
  url: `file://${rawTarget}`
}))

const previousDesktop = window.hermesDesktop

function renderSandboxImage(text = `![Diagram](${SANDBOX_ALIAS})`) {
  return render(<MarkdownTextContent isRunning={false} text={text} />)
}

describe('Markdown sandbox image through the owner-aware fs boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete window.document.documentElement.dataset.hermesDesktopHost
    window.hermesDesktop = { api, normalizePreviewTarget, readFileDataUrl, readFileText } as never
  })

  afterEach(() => {
    cleanup()
    $connection.set(null)
    $selectedStoredSessionId.set(null)
    setApiRequestConnection(null)
    setSessionOwnerResolver(null)
    delete window.document.documentElement.dataset.hermesDesktopHost
    window.hermesDesktop = previousDesktop
  })

  it('reads an inline sandbox image through the owning session connection with the exact resolved path', async () => {
    // Local-primary window; the transcript's session is owned by a remote connection.
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    renderSandboxImage()

    const image = await screen.findByRole('img', { name: 'Diagram' })

    expect(image.getAttribute('src')).toBe(IMAGE_DATA_URL)
    // The read names the resolved absolute path, the session id, and the
    // owning connection/profile — never the raw alias and never this disk.
    expect(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
  })

  it('reads a clean wrapped GENERATED image exactly once with canonical owner identity', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    renderSandboxImage(`![Diagram](${WRAPPED_SANDBOX_ALIAS})`)

    const image = await screen.findByRole('img', { name: 'Diagram' })

    expect(image.getAttribute('src')).toBe(IMAGE_DATA_URL)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
  })

  it('keeps a known owner on the ambient remote connection on its valid profile-scoped form', async () => {
    // Remote-primary window; the session's resolved owner IS the ambient connection.
    $connection.set({ connectionId: 'conn-a', mode: 'remote', profile: 'default' } as never)
    setApiRequestConnection('conn-a')
    setSessionOwnerResolver(id => (id === 'ambient-chat' ? { connectionId: 'conn-a', profile: 'default' } : null))
    $selectedStoredSessionId.set('ambient-chat')

    renderSandboxImage()

    const image = await screen.findByRole('img', { name: 'Diagram' })

    expect(image.getAttribute('src')).toBe(IMAGE_DATA_URL)
    expect(api).toHaveBeenCalledWith({
      connectionId: 'conn-a',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=ambient-chat`,
      profile: 'default'
    })
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it.each([
    ['a local-owned session', 'local', 'local-chat'],
    ['an unknown-owner session', 'local', 'unknown-chat'],
    ['no selected session', 'local', null]
  ])('fails closed for %s with no local or API read', async (_label, mode, sessionId) => {
    $connection.set({ mode, profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => {
      if (id === 'remote-chat') {
        return { connectionId: 'box-b', profile: 'ops' }
      }

      return id === 'local-chat' ? { connectionId: 'local', profile: 'default' } : null
    })
    $selectedStoredSessionId.set(sessionId)

    renderSandboxImage()

    // The image degrades to its failure note; no read ever fires.
    await screen.findByText(/Couldn't load/)
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
  })

  it('fails closed on a remote-primary window when the session owner is unknown (no sessionless fallback)', async () => {
    $connection.set({ connectionId: 'conn-a', mode: 'remote', profile: 'default' } as never)
    setApiRequestConnection('conn-a')
    // The resolver knows nothing about this session.
    setSessionOwnerResolver(() => null)
    $selectedStoredSessionId.set('unknown-chat')

    renderSandboxImage()

    await screen.findByText(/Couldn't load/)
    await new Promise(resolve => setTimeout(resolve, 50))

    // Without the owner proof this would ride the ambient connection
    // sessionless; it must not reach the API at all.
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
  })

  it.each([
    ['dot segments', '![Dot](sandbox:/mnt/data/../../etc/passwd)'],
    ['an authority/UNC form', '![Unc](sandbox://host/share/diagram.png)'],
    ['a relative target', '![Rel](sandbox:relative/path.png)'],
    ['an encoded separator', '![Enc](sandbox:/mnt/data%2F..%2Fsecret.png)'],
    ['a non-image sandbox target', '![Clip](sandbox:/mnt/data/clip.mp4)'],
    ['a directly linked image', '[![Direct](sandbox:/mnt/data/diagram.png)](https://example.test)'],
    ['a formatted image nested in a link', '[**![Formatted](sandbox:/mnt/data/diagram.png)**](https://example.test)'],
    ['a directly linked wrapped image', `[![WrappedDirect](${WRAPPED_SANDBOX_ALIAS})](https://example.test)`],
    [
      'a formatted wrapped image nested in a link',
      `[**![WrappedFormatted](${WRAPPED_SANDBOX_ALIAS})**](https://example.test)`
    ]
  ])('leaves %s out of the image pipeline with no read', async (_label, text) => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(text)

    await waitFor(() => expect(container.textContent).toMatch(/Dot|Unc|Rel|Enc|Clip|Direct|Formatted/))
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(container.querySelector('img')).toBeNull()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a same-block reference-linked image in a blockquote',
      '> [ref]: https://example.test\n> [**![Reference](sandbox:/mnt/data/diagram.png)**][ref]'
    ],
    [
      'a same-block imageReference with a sandbox definition',
      '> [img]: sandbox:/mnt/data/diagram.png\n> ![ImageReference][img]'
    ],
    [
      'a same-block hand-authored full reference internal door',
      '> [ref]: #sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png\n> [**HandReference**][ref]'
    ],
    [
      'a same-block hand-authored collapsed reference internal door',
      '> [HandCollapsed]: #sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png\n> [HandCollapsed][]'
    ],
    [
      'a same-block hand-authored shortcut reference internal door',
      '> [HandShortcut]: #sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png\n> [HandShortcut]'
    ],
    [
      'a same-block wrapped reference-linked image in a blockquote',
      `> [ref]: https://example.test\n> [**![WrappedReference](${WRAPPED_SANDBOX_ALIAS})**][ref]`
    ],
    [
      'a same-block wrapped imageReference with a sandbox definition',
      `> [img]: ${WRAPPED_SANDBOX_ALIAS}\n> ![WrappedImageReference][img]`
    ],
    [
      'a same-block hand-authored wrapped full reference internal door',
      `> [ref]: ${WRAPPED_SANDBOX_IMAGE_HREF}\n> [**HandWrappedReference**][ref]`
    ],
    [
      'a same-block hand-authored literal wrapped full reference internal door',
      `> [ref]: ${LITERAL_WRAPPED_SANDBOX_IMAGE_HREF}\n> [**HandWrappedLiteralReference**][ref]`
    ],
    [
      'a same-block hand-authored wrapped collapsed reference internal door',
      `> [HandWrappedCollapsed]: ${WRAPPED_SANDBOX_IMAGE_HREF}\n> [HandWrappedCollapsed][]`
    ],
    [
      'a same-block hand-authored wrapped shortcut reference internal door',
      `> [HandWrappedShortcut]: ${WRAPPED_SANDBOX_IMAGE_HREF}\n> [HandWrappedShortcut]`
    ]
  ])('keeps %s out of the automatic image pipeline with no read', async (_label, text) => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const getGatewayFileStreamUrl = vi.fn(async () => {
      throw new Error('native stream bridge must not serve a sandbox alias')
    })
    window.hermesDesktop = {
      api,
      getGatewayFileStreamUrl,
      normalizePreviewTarget,
      readFileDataUrl,
      readFileText
    } as never

    const { container } = renderSandboxImage(text)

    await new Promise(resolve => setTimeout(resolve, 100))

    expect(container.querySelector('img')).toBeNull()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(getGatewayFileStreamUrl).not.toHaveBeenCalled()
  })

  it('keeps raw HTML sandbox images and hand-authored internal links inert with no read', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(
      '<img src="sandbox:/mnt/data/diagram.png" alt="Raw" /> ' +
        `<img src="${WRAPPED_SANDBOX_ALIAS}" alt="RawWrapped" /> ` +
        '<a href="sandbox:/mnt/data/diagram.png">Raw link</a> ' +
        `<a href="${WRAPPED_SANDBOX_ALIAS}">Raw wrapped link</a> ` +
        '[Hand media](#media-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png) ' +
        '[Hand unsafe](#sandbox-image:sandbox%3A%2Fmnt%2Fdata%2F..%2Fsecret.png) ' +
        '[Hand video](#sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fclip.mp4)'
    )

    await waitFor(() => expect(container.textContent).toContain('Hand video'))
    await new Promise(resolve => setTimeout(resolve, 50))

    // No automatic image read, no sandbox: src/href left in the DOM.
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[src*="sandbox:"], [href*="sandbox:"]')).toBeNull()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it('keeps a foreign/previewOnly surface inert with no automatic read', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = render(<MessageTextContent media={false} previewOnly text={`![Diagram](${SANDBOX_ALIAS})`} />)

    await screen.findByText('Diagram')
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('a')).toBeNull()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it('keeps VALID hand-authored #sandbox-image: markdown links inert, including entity-encoded forms', async () => {
    // A hand-authored link that decodes to a perfectly valid sandbox image must
    // NOT open the door: only the remark image->link rewrite may do that. These
    // hrefs are valid, so without generated-only enforcement they would auto-read.
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(
      '[Hand](#sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png)' +
        '[HandNumeric](#sandbox-image&#58;sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png)' +
        '[HandNamed](#&#115;andbox-image&colon;sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png)' +
        `[HandWrapped](${WRAPPED_SANDBOX_IMAGE_HREF})` +
        `[HandWrappedLiteral](${LITERAL_WRAPPED_SANDBOX_IMAGE_HREF})` +
        `[HandWrappedNumeric](#sandbox-image&#58;${encodeURIComponent(WRAPPED_SANDBOX_ALIAS)})` +
        `[HandWrappedNamed](#&#115;andbox-image&colon;${encodeURIComponent(WRAPPED_SANDBOX_ALIAS)})` +
        `[HandWrappedEntityBacktick](#sandbox-image&colon;&#96;${encodeURIComponent(SANDBOX_ALIAS)}&#96;)`
    )

    await new Promise(resolve => setTimeout(resolve, 50))

    expect(container.querySelector('img')).toBeNull()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    for (const label of [
      'HandNamed',
      'HandWrapped',
      'HandWrappedLiteral',
      'HandWrappedNumeric',
      'HandWrappedNamed',
      'HandWrappedEntityBacktick'
    ]) {
      expect(container.textContent).toContain(label)
    }
    expect(container.querySelector('[href*="sandbox-image"]')).toBeNull()
  })

  it('keeps a raw HTML <a href="#sandbox-image:..."> inert with no read (cannot forge the generated door)', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(
      '<a href="#sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png">RawLink</a>' +
        '<a href="#sandbox-image&#58;sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png">RawEntity</a>' +
        '<a href="#&#115;andbox-image&colon;sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png">RawNamedEntity</a>' +
        '<a HREF=#sandbox-image:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png>RawUnquoted</a>' +
        "<a href='#sandbox-image&colon;sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png'>RawSingleQuoted</a>" +
        `<a href="${WRAPPED_SANDBOX_IMAGE_HREF}">RawWrapped</a>` +
        `<a href="${LITERAL_WRAPPED_SANDBOX_IMAGE_HREF}">RawWrappedLiteral</a>` +
        `<a href="#sandbox-image&#58;${encodeURIComponent(WRAPPED_SANDBOX_ALIAS)}">RawWrappedEntity</a>` +
        `<a href="#sandbox-image&colon;&#96;${encodeURIComponent(SANDBOX_ALIAS)}&#96;">RawWrappedEntityBacktick</a>` +
        '<a href="#ordinary">Ordinary</a>'
    )

    await new Promise(resolve => setTimeout(resolve, 50))

    expect(container.querySelector('img')).toBeNull()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    for (const label of [
      'RawLink',
      'RawEntity',
      'RawNamedEntity',
      'RawUnquoted',
      'RawSingleQuoted',
      'RawWrapped',
      'RawWrappedLiteral',
      'RawWrappedEntity',
      'RawWrappedEntityBacktick',
      'Ordinary'
    ]) {
      expect(container.textContent).toContain(label)
    }
    expect(container.querySelector('[href*="sandbox-image"]')).toBeNull()
  })

  it('keeps a malformed unquoted raw anchor door inert without erasing its ancestry', async () => {
    const getGatewayFileStreamUrl = vi.fn(async () => {
      throw new Error('native stream bridge must not serve a sandbox alias')
    })
    window.hermesDesktop = {
      api,
      getGatewayFileStreamUrl,
      normalizePreviewTarget,
      readFileDataUrl,
      readFileText
    } as never

    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(
      '> <div><a href=#sandbox-image:sandbox:/mnt/data=x/diagram.png>\n>\n> ![Linked](sandbox:/mnt/data/diagram.png)'
    )

    await new Promise(resolve => setTimeout(resolve, 100))

    expect(api).not.toHaveBeenCalled()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[href*="sandbox-image"]')).toBeNull()
    // Harden renders the preserved, neutralized raw <a> as a blocked span.
    // Its place inside the raw div around the linked image proves that the
    // opening anchor survived the custom gate instead of being deleted.
    const blockedRawAnchor = container.querySelector('blockquote > div > span[title^="Blocked URL"]')
    expect(blockedRawAnchor, container.innerHTML).not.toBeNull()
    expect(blockedRawAnchor?.textContent).toContain('[Image blocked: Linked]')
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(getGatewayFileStreamUrl).not.toHaveBeenCalled()
  })

  it('still reads a valid unlinked image when a malformed non-anchor raw door is neutralized', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(
      '> <div title="raw-control" href=#sandbox-image:sandbox:/mnt/data=x/diagram.png>\n>\n> ![Free](sandbox:/mnt/data/diagram.png)'
    )

    const image = await screen.findByRole('img', { name: 'Free' })

    expect(image.getAttribute('src')).toBe(IMAGE_DATA_URL)
    expect(container.querySelector('div[title="raw-control"]')).not.toBeNull()
    expect(container.querySelector('[href*="sandbox-image"]')).toBeNull()
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
  })

  it('keeps raw wrapped doors inert while allowing a later generated wrapped image', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(
      `> <div title="raw-control" href="${WRAPPED_SANDBOX_IMAGE_HREF}">\n>\n> ![FreeWrapped](${WRAPPED_SANDBOX_ALIAS})`
    )

    const image = await screen.findByRole('img', { name: 'FreeWrapped' })

    expect(image.getAttribute('src')).toBe(IMAGE_DATA_URL)
    expect(container.querySelector('[href*="sandbox-image"]')).toBeNull()
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
  })

  it('keeps a hand-authored #media: sandbox audio/video link inert with no native, API or token read', async () => {
    // Before the guard this routed through MediaAttachment ->
    // resolveMediaPlaybackSrc into the native gateway-stream bridge with the
    // raw alias, bypassing the owner-aware boundary.
    const getGatewayFileStreamUrl = vi.fn(async () => {
      throw new Error('native bridge must not serve a sandbox alias')
    })
    window.hermesDesktop = {
      api,
      getGatewayFileStreamUrl,
      normalizePreviewTarget,
      readFileDataUrl,
      readFileText
    } as never

    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(
      '[Clip](#media:sandbox%3A%2Fmnt%2Fdata%2Fclip.mp4)' +
        '[Control](#media:%00sandbox%3A%2Fmnt%2Fdata%2Fcontrol.mp3)' +
        '[WrappedClip](#media:%60sandbox%3A%2Fmnt%2Fdata%2Fclip.mp4%60)' +
        '[WrappedAudio](#media:%60sandbox%3A%2Fmnt%2Fdata%2Fclip.mp3%60)' +
        '[WrappedImage](#media:%60sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png%60)'
    )

    await waitFor(() => expect(container.textContent).toContain('Clip'))
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(container.querySelector('video, audio, button')).toBeNull()
    expect(getGatewayFileStreamUrl).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Control')
  })

  it('fails closed in resolveMediaPlaybackSrc for a sandbox audio/video alias with no native or API read', async () => {
    const getGatewayFileStreamUrl = vi.fn(async () => 'hermes-media://remote/ticketed')
    window.hermesDesktop = {
      api,
      getGatewayFileStreamUrl,
      normalizePreviewTarget,
      readFileDataUrl,
      readFileText
    } as never

    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))

    for (const path of ['sandbox:/mnt/data/clip.mp3', 'sandbox:/mnt/data/clip.mp4']) {
      await expect(
        resolveMediaPlaybackSrc(path, { connectionId: 'box-b', profile: 'ops' }, 'remote-chat')
      ).rejects.toThrow(/sandbox audio\/video/)
    }

    expect(getGatewayFileStreamUrl).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it('rejects a nested sandbox preview href before Electron normalization on mount', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage('[Nested](#preview:sandbox%253A%252Fmnt%252Fdata%252Fnested.zip)')

    await new Promise(resolve => setTimeout(resolve, 100))

    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Nested')
  })

  it('uses owner-checked download for a failed sandbox image Open instead of external file routing', async () => {
    const openExternal = vi.fn(async () => undefined)
    const saveGatewayFile = vi.fn(async () => ({ saved: true }))
    const failingApi = vi.fn(async ({ path }: { path: string }) => {
      throw new Error(`missing ${path}`)
    })
    window.hermesDesktop = {
      api: failingApi,
      normalizePreviewTarget,
      openExternal,
      readFileDataUrl,
      readFileText,
      saveGatewayFile
    } as never

    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    renderSandboxImage()
    fireEvent.click(await screen.findByRole('button', { name: 'Open image' }))

    await waitFor(() => {
      expect(openExternal.mock.calls.length + saveGatewayFile.mock.calls.length).toBeGreaterThan(0)
    })

    expect(openExternal).not.toHaveBeenCalled()
    expect(saveGatewayFile).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: SANDBOX_PATH,
      profile: 'ops',
      sessionId: 'remote-chat',
      suggestedName: 'diagram.png'
    })
  })

  it.each([
    ['a direct image', '<a href="https://example.test">![RawHtmlLink](sandbox:/mnt/data/diagram.png)</a>'],
    [
      'a formatted image in an uppercase anchor',
      '<A HREF="https://example.test">**![RawHtmlFormatted](sandbox:/mnt/data/diagram.png)**</A>'
    ],
    [
      'an image after a cross-parent opening anchor',
      '**<a href="https://example.test">bold**![RawHtmlCrossParent](sandbox:/mnt/data/diagram.png)</a>'
    ],
    [
      'a wrapped direct image in a raw anchor',
      `<a href="https://example.test">![RawHtmlWrappedLink](${WRAPPED_SANDBOX_ALIAS})</a>`
    ],
    [
      'a wrapped formatted image in an uppercase anchor',
      `<A HREF="https://example.test">**![RawHtmlWrappedFormatted](${WRAPPED_SANDBOX_ALIAS})**</A>`
    ],
    [
      'a wrapped image after a cross-parent opening anchor',
      `**<a href="https://example.test">bold**![RawHtmlWrappedCrossParent](${WRAPPED_SANDBOX_ALIAS})</a>`
    ]
  ])('keeps %s inside a raw HTML link anchor out of the automatic image pipeline', async (_label, text) => {
    const getGatewayFileStreamUrl = vi.fn(async () => 'hermes-media://remote/ticketed')
    window.hermesDesktop = {
      api,
      getGatewayFileStreamUrl,
      normalizePreviewTarget,
      readFileDataUrl,
      readFileText
    } as never

    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    const { container } = renderSandboxImage(text)

    await new Promise(resolve => setTimeout(resolve, 100))

    expect(container.querySelector('img')).toBeNull()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(getGatewayFileStreamUrl).not.toHaveBeenCalled()
  })

  it.each([
    ['an anchor-like HTML comment', 'Before <!-- <a> --> ![Unlinked](sandbox:/mnt/data/diagram.png)', 'Unlinked'],
    [
      'a cross-parent closing anchor',
      '<a href="https://example.test">**bold</a>**![Free](sandbox:/mnt/data/diagram.png)',
      'Free'
    ]
  ])('still reads an unlinked image beside %s', async (_label, text, alt) => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))
    $selectedStoredSessionId.set('remote-chat')

    renderSandboxImage(text)

    const image = await screen.findByRole('img', { name: alt })
    expect(image.getAttribute('src')).toBe(IMAGE_DATA_URL)
    expect(api).toHaveBeenCalledWith({
      connectionId: 'box-b',
      path: `/api/fs/read-data-url?path=${encodeURIComponent(SANDBOX_PATH)}&session_id=remote-chat`,
      profile: 'ops'
    })
  })

  it('fails closed for non-image sandbox display and file playback reads', async () => {
    const getGatewayFileStreamUrl = vi.fn(async () => 'hermes-media://remote/ticketed')
    window.hermesDesktop = {
      api,
      getGatewayFileStreamUrl,
      normalizePreviewTarget,
      readFileDataUrl,
      readFileText
    } as never

    $connection.set({ mode: 'local', profile: 'default' } as never)
    setApiRequestConnection('local')
    setSessionOwnerResolver(id => (id === 'remote-chat' ? { connectionId: 'box-b', profile: 'ops' } : null))

    for (const path of ['sandbox:/mnt/data/clip.mp3', 'sandbox:/mnt/data/report.zip']) {
      await expect(resolveMediaDisplaySrc(path, undefined, 'remote-chat')).rejects.toThrow(/sandbox.*image/i)
    }

    await expect(resolveMediaPlaybackSrc('sandbox:/mnt/data/report.zip', undefined, 'remote-chat')).rejects.toThrow(
      /sandbox.*image/i
    )
    expect(getGatewayFileStreamUrl).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
  })

  it('still decodes legitimate non-sandbox #media: hrefs while rejecting sandbox aliases', () => {
    expect(mediaPathFromMarkdownHref('#media:%2Ftmp%2Fclip.mp4')).toBe('/tmp/clip.mp4')
    expect(mediaPathFromMarkdownHref('#media:sandbox%3A%2Fmnt%2Fdata%2Fclip.mp4')).toBeNull()
    expect(mediaPathFromMarkdownHref('#media:sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png')).toBeNull()
  })
})
