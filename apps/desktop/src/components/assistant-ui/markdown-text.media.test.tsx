import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { registry } from '@/contrib/registry'
import { mediaPathFromMarkdownHref } from '@/lib/media'
import { TRANSCRIPT_DIRECTIVE_AREA, type TranscriptDirectiveContribution } from '@/lib/transcript-directives'
import { $connection } from '@/store/session'

import { MarkdownImage, MarkdownTextContent, MessageTextContent } from './markdown-text'

const REMOTE_IMAGE_PATH = '/home/user/project/images/remote-preview.png'
const REMOTE_IMAGE_DATA_URL = 'data:image/png;base64,cmVtb3RlLWltYWdl'

describe('MarkdownTextContent remote images', () => {
  const api = vi.fn(async ({ path }: { path: string }) => {
    if (path.startsWith('/api/fs/read-data-url?')) {
      return { dataUrl: REMOTE_IMAGE_DATA_URL }
    }

    throw new Error(`unexpected path ${path}`)
  })

  let originalDesktop: typeof window.hermesDesktop

  beforeEach(() => {
    api.mockClear()
    originalDesktop = window.hermesDesktop
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: { api }
    })
    $connection.set({ mode: 'remote', profile: 'remote-work' } as never)
  })

  afterEach(() => {
    cleanup()
    $connection.set(null)
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: originalDesktop
    })
  })

  it('passes the gateway bridge data URL through Streamdown to the zoomable image', async () => {
    render(<MarkdownTextContent isRunning={false} text={`![Remote preview](${REMOTE_IMAGE_PATH})`} />)

    const image = await screen.findByRole('img', { name: 'Remote preview' })

    expect(image.getAttribute('src')).toBe(REMOTE_IMAGE_DATA_URL)
    expect(api).toHaveBeenCalledWith({
      path: '/api/fs/read-data-url?path=%2Fhome%2Fuser%2Fproject%2Fimages%2Fremote-preview.png',
      profile: 'remote-work'
    })
  })

  it('keeps foreign-history images, file links and a real registered directive inert', async () => {
    const live = vi.fn(() => <div data-testid="foreign-live-card">Live action</div>)

    const dispose = registry.register({
      id: 'test:foreign-history',
      area: TRANSCRIPT_DIRECTIVE_AREA,
      source: 'plugin:test',
      data: { name: 'foreign-history', render: live } satisfies TranscriptDirectiveContribution
    })

    try {
      // Positive control: this exact registered directive mounts in ordinary chat.
      const ordinary = render(<MessageTextContent media={false} text="::foreign-history" />)
      await screen.findByTestId('foreign-live-card')
      ordinary.unmount()
      live.mockClear()
      api.mockClear()

      const foreign = render(
        <MessageTextContent
          media={false}
          previewOnly
          text={`![Foreign image](${REMOTE_IMAGE_PATH})\n\n[Owner notes](/home/user/project/notes.md)\n\n::foreign-history\n\nMEDIA:/home/user/project/private.mp3\n\n[Relative notes](notes.md) [File URI](file:///home/peer/private.md) [Sandbox](sandbox:/mnt/data/eci-preview.html) [Hand preview](#preview:sandbox%3A%2Fmnt%2Fdata%2Feci-preview.html) ![Hand image](#media-image:sandbox%3A%2Fmnt%2Fdata%2Feci-preview.html) <a href="sandbox:/mnt/data/eci-preview.html">Raw sandbox</a> <img src="sandbox:/mnt/data/eci-preview.html" /> [Credential URL](https://user:secret@example.com/private) [Unsafe script](javascript:alert(1))`}
        />
      )

      await screen.findByText('Foreign image')
      expect(screen.getByText('Owner notes')).toBeTruthy()
      expect(foreign.container.textContent).toContain('::foreign-history')
      expect(foreign.container.textContent).toContain('MEDIA:/home/user/project/private.mp3')
      expect(foreign.container.querySelector('a, img, video, audio, button')).toBeNull()
      expect(screen.queryByTestId('foreign-live-card')).toBeNull()
      expect(live).not.toHaveBeenCalled()
      expect(api).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  it('opens only an explicit web link from foreign history, with only the sanitized address and the safe target', async () => {
    const view = render(<MessageTextContent media={false} previewOnly text={'Read [the release notes](https://example.com/notes?x=1 "Release notes").'} />)
    const link = await screen.findByRole('link', { name: 'the release notes' })
    expect(link.getAttribute('href')).toBe('https://example.com/notes?x=1')
    expect(view.container.querySelectorAll('a')).toHaveLength(1)
    // Nothing the renderer hands the link component (its node, a title, a target) reaches the anchor.
    expect(link.getAttributeNames().sort()).toEqual(['class', 'href', 'rel', 'target'])
    expect([link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['_blank', 'noopener noreferrer'])
    expect(api).not.toHaveBeenCalled()
  })

  // The parsed hostname folds decimal, octal, hex, dotted-unicode and percent-encoded spellings;
  // bracketed IPv6 hosts are already blocked by the renderer's URL hardening.
  it.each([
    'http://127.0.0.1:9119/api/status', 'http://2130706433/', 'http://0177.0.0.1/', 'http://0x7f000001/',
    'http://①②⑦.0.0.1/', 'https://%6c%6f%63%61%6c%68%6f%73%74/', 'http://localhost./', 'http://dash.localhost/',
    'http://0.0.0.0:8080/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fe80::1]/', 'http://[fd12:3456::1]/',
    'http://169.254.169.254/latest/meta-data/', 'http://10.1.2.3/', 'http://172.16.0.1/', 'http://192.168.1.1/'
  ])('keeps a foreign link to a local or private host as text: %s', async href => {
    const view = render(<MessageTextContent media={false} previewOnly text={`Open [the dashboard](${href}) or [the docs](https://example.com/docs).`} />)
    await screen.findByRole('link', { name: 'the docs' })
    expect(screen.getByText(/the dashboard/).closest('a')).toBeNull()
    expect(view.container.querySelectorAll('a')).toHaveLength(1)
  })

  it('shows a foreign svg fence as its source instead of drawing it', async () => {
    const fence = '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><circle cx="2" cy="2" r="1"/></svg>\n```'
    // Positive control: ordinary chat draws the same fence.
    const ordinary = render(<MessageTextContent text={fence} />)
    await waitFor(() => expect(ordinary.container.querySelector('circle')).toBeTruthy())
    ordinary.unmount()

    const foreign = render(<MessageTextContent media={false} previewOnly text={fence} />)
    await waitFor(() => expect(foreign.container.textContent).toContain('<circle'))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(foreign.container.querySelector('svg circle')).toBeNull()
  })
})

// Regression for #40896: generated media often arrives as image markdown
// (`![clip](clip.mp4)`). A raw <img> with a video/audio source paints a
// broken-image icon even though the file is valid, so MarkdownImage must route
// video/audio sources to the proper <video>/<audio> element.
describe('MarkdownImage media routing', () => {
  afterEach(cleanup)

  it('renders a <video> (not a broken <img>) for a video source', async () => {
    const { container } = render(<MarkdownImage alt="clip" src="file:///tmp/clip.mp4" />)

    await waitFor(() => expect(container.querySelector('video')).not.toBeNull())
    expect(container.querySelector('img')).toBeNull()
  })

  it('renders an <audio> element for an audio source', async () => {
    const { container } = render(<MarkdownImage alt="note" src="file:///tmp/note.mp3" />)

    await waitFor(() => expect(container.querySelector('audio')).not.toBeNull())
    expect(container.querySelector('img')).toBeNull()
  })

  it('still renders an <img> for an image source', () => {
    const { container } = render(<MarkdownImage alt="pic" src="file:///tmp/pic.png" />)

    expect(container.querySelector('video')).toBeNull()
    expect(container.querySelector('audio')).toBeNull()
  })
})

// Webapp audio/video play from stream-ticket URLs that expire. An element
// that already loaded needs a fresh ticket for its next range request (a seek,
// or play after a long pause) instead of degrading to "Open file" for good.
describe('MarkdownImage stream-ticket renewal', () => {
  const mint = vi.fn()
  let originalDesktop: typeof window.hermesDesktop

  const audioSrc = (container: HTMLElement) => container.querySelector('audio')?.getAttribute('src')

  beforeEach(() => {
    let minted = 0

    mint.mockReset().mockImplementation(async () => `https://hermes.test/api/files/stream?ticket=t${++minted}`)
    originalDesktop = window.hermesDesktop
    Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { getGatewayFileStreamUrl: mint } })
  })

  afterEach(() => {
    cleanup()
    Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: originalDesktop })
  })

  it('re-mints the source after a loaded element errors and resumes where it stopped', async () => {
    const { container } = render(<MarkdownImage alt="note" src="/srv/media/note.mp3" />)

    await waitFor(() => expect(audioSrc(container)).toBe('https://hermes.test/api/files/stream?ticket=t1'))
    const audio = container.querySelector('audio')!
    fireEvent.loadedMetadata(audio)
    audio.currentTime = 42
    fireEvent.error(audio)

    await waitFor(() => expect(audioSrc(container)).toBe('https://hermes.test/api/files/stream?ticket=t2'))
    audio.currentTime = 0
    fireEvent.loadedMetadata(audio)
    expect(audio.currentTime).toBe(42)
    expect(screen.queryByText('Open audio file')).toBeNull()
  })

  it('offers the file instead when a source fails before it ever loads', async () => {
    const { container } = render(<MarkdownImage alt="note" src="/srv/media/note.mp3" />)

    await waitFor(() => expect(audioSrc(container)).toBe('https://hermes.test/api/files/stream?ticket=t1'))
    fireEvent.error(container.querySelector('audio')!)

    expect(await screen.findByText('Open audio file')).toBeTruthy()
    expect(mint).toHaveBeenCalledTimes(1)
  })
})

describe('MessageTextContent MEDIA directives', () => {
  afterEach(cleanup)

  it('renders a raw audio MEDIA directive through the canonical player instead of exposing the directive', async () => {
    const { container } = render(<MessageTextContent text="MEDIA:/tmp/group-voice.mp3" />)

    await waitFor(() => expect(container.querySelector('audio[controls]')).not.toBeNull())
    expect(container.textContent).not.toContain('MEDIA:')
  })
})

describe('MessageTextContent filesystem markdown images', () => {
  const api = vi.fn()
  const originalDesktop = window.hermesDesktop
  const SHOT_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

  beforeEach(() => {
    api.mockReset().mockResolvedValue({ dataUrl: SHOT_DATA_URL })
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: { api }
    })
    $connection.set({ mode: 'remote' } as never)
  })

  afterEach(() => {
    cleanup()
    $connection.set(null)
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: originalDesktop
    })
  })

  it.each([
    ['file URL', '![Desktop capture](file:///tmp/screenshot.png)', 'Desktop capture', '/tmp/screenshot.png'],
    ['home tilde path', '![Home capture](~/.hermes/cache/images/shot.png)', 'Home capture', '~/.hermes/cache/images/shot.png'],
    ['Windows backslash path', '![Win capture](C:\\Users\\demo\\shot.png)', 'Win capture', 'C:\\Users\\demo\\shot.png'],
    ['Windows forward-slash path', '![Win slash](C:/Users/demo/shot.png)', 'Win slash', 'C:/Users/demo/shot.png'],
    [
      'angle-bracket path with spaces',
      '![Spaced shot](</tmp/Screenshot 2026-12-07.png>)',
      'Spaced shot',
      '/tmp/Screenshot 2026-12-07.png'
    ],
    [
      'tilde angle-bracket path with spaces',
      '![Home spaced](<~/Desktop/Screenshot 2026-12-07.png>)',
      'Home spaced',
      '~/Desktop/Screenshot 2026-12-07.png'
    ],
    [
      'angle-bracket path with parentheses',
      '![Paren shot](</tmp/Screenshot (1).png>)',
      'Paren shot',
      '/tmp/Screenshot (1).png'
    ],
    [
      'bare POSIX path with balanced parentheses',
      '![Bare paren shot](/tmp/shot(1).png)',
      'Bare paren shot',
      '/tmp/shot(1).png'
    ],
    [
      'bare path with nested parentheses',
      '![Nested paren shot](/tmp/a(b(1)).png)',
      'Nested paren shot',
      '/tmp/a(b(1)).png'
    ],
    [
      'bare file URL with balanced parentheses',
      '![File paren shot](file:///tmp/shot(1).png)',
      'File paren shot',
      '/tmp/shot(1).png'
    ],
    [
      'nested brackets in alt text',
      '![Dashboard [prod]](file:///tmp/prod-shot.png)',
      'Dashboard [prod]',
      '/tmp/prod-shot.png'
    ],
    [
      'escaped bracket in alt text',
      '![Dashboard \\] prod](file:///tmp/escaped-shot.png)',
      'Dashboard ] prod',
      '/tmp/escaped-shot.png'
    ],
    [
      'surrounding whitespace around destination',
      '![Padded shot]( ~/shot.png )',
      'Padded shot',
      '~/shot.png'
    ],
    [
      'trailing whitespace after title',
      '![Titled padded](file:///tmp/titled-pad.png "Screen" )',
      'Titled padded',
      '/tmp/titled-pad.png'
    ],
    ['optional markdown title', '![Titled shot](file:///tmp/titled.png "Screen")', 'Titled shot', '/tmp/titled.png']
  ])('renders %s inline instead of blocking it in Streamdown', async (_label, markdown, expectedAlt, expectedPath) => {
    const { container } = render(<MessageTextContent text={markdown} />)

    const image = await screen.findByRole('img', { name: expectedAlt })

    expect(image.getAttribute('src')).toBe(SHOT_DATA_URL)
    expect(container.textContent).not.toContain('Image blocked')
    expect(container.textContent).not.toContain('.png)')
    expect(api).toHaveBeenCalledWith(
      expect.objectContaining({
        path: `/api/fs/read-data-url?path=${encodeURIComponent(expectedPath)}`
      })
    )
  })

  it('preserves surrounding prose parentheses around a bare parenthesized image path', async () => {
    const { container } = render(<MessageTextContent text="(see ![Wrapped](/tmp/shot(1).png))" />)

    const image = await screen.findByRole('img', { name: 'Wrapped' })

    expect(image.getAttribute('src')).toBe(SHOT_DATA_URL)
    expect(container.textContent).toContain('(see ')
    expect(container.textContent).toContain(')')
    expect(container.textContent).not.toContain('.png)')
    expect(api).toHaveBeenCalledWith(
      expect.objectContaining({
        path: `/api/fs/read-data-url?path=${encodeURIComponent('/tmp/shot(1).png')}`
      })
    )
  })

  it('renders empty-alt file:// markdown images inline instead of blocking them', async () => {
    const { container } = render(<MessageTextContent text="![](file:///tmp/blank-alt.png)" />)

    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe(SHOT_DATA_URL))
    expect(container.textContent).not.toContain('Image blocked')
    expect(api).toHaveBeenCalledWith(
      expect.objectContaining({
        path: `/api/fs/read-data-url?path=${encodeURIComponent('/tmp/blank-alt.png')}`
      })
    )
  })

  it('keeps previewOnly inert for file:// and ~/ markdown images', async () => {
    const { container } = render(
      <MessageTextContent
        media={false}
        previewOnly
        text={'![Foreign file](file:///tmp/foreign.png)\n\n![Foreign home](~/foreign.png)'}
      />
    )

    expect(await screen.findByText('Foreign file')).toBeTruthy()
    expect(screen.getByText('Foreign home')).toBeTruthy()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('a')).toBeNull()
    expect(api).not.toHaveBeenCalled()
  })

  it('leaves filesystem markdown images inside code spans and fences untouched', async () => {
    const { container } = render(
      <MessageTextContent
        text={'Inline: `![inline](file:///tmp/a.png)`\n\n```md\n![fenced](~/b.png)\n```'}
      />
    )

    await waitFor(() => expect(container.textContent).toContain('![fenced](~/b.png)'))
    expect(container.textContent).toContain('![inline](file:///tmp/a.png)')
    expect(container.querySelector('img')).toBeNull()
    expect(api).not.toHaveBeenCalled()
  })

  it('rejects hand-authored #media-image: links that target remote or non-filesystem URLs', async () => {
    const { container } = render(
      <MessageTextContent
        text={
          '[Remote](https://example.com/ok) [Sneaky](#media-image:https%3A%2F%2Fevil.example%2Fpixel.png) [ProtoRel](#media-image:%2F%2Fevil.example%2Fpixel.png) [Data](#media-image:data%3Aimage%2Fpng%3Bbase64%2CAAAA)'
        }
      />
    )

    await waitFor(() => expect(container.textContent).toContain('Sneaky'))
    expect(container.querySelector('img')).toBeNull()
    expect(api).not.toHaveBeenCalled()
  })
})

describe('MessageTextContent sandbox media links', () => {
  const api = vi.fn()
  const mint = vi.fn()
  const normalizePreviewTarget = vi.fn()
  const readFileDataUrl = vi.fn()
  const readFileText = vi.fn()
  const saveGatewayFile = vi.fn()
  let originalDesktop: typeof window.hermesDesktop

  beforeEach(() => {
    api.mockReset()
    mint.mockReset().mockResolvedValue('https://hermes.test/api/files/stream?ticket=media-test')
    normalizePreviewTarget.mockReset()
    readFileDataUrl.mockReset()
    readFileText.mockReset()
    saveGatewayFile.mockReset()
    originalDesktop = window.hermesDesktop
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: {
        api,
        getGatewayFileStreamUrl: mint,
        normalizePreviewTarget,
        readFileDataUrl,
        readFileText,
        saveGatewayFile
      }
    })
    $connection.set({ mode: 'remote', profile: 'remote-work' } as never)
  })

  afterEach(() => {
    cleanup()
    $connection.set(null)
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: originalDesktop
    })
  })

  it('keeps sandbox audio and video aliases away from automatic playback routes', async () => {
    const positive = render(<MessageTextContent text={'[Local](#media:%2Ftmp%2F100%25.mp3)'} />)
    await waitFor(() => expect(mint).toHaveBeenCalled())
    positive.unmount()
    mint.mockClear()
    api.mockClear()

    const { container } = render(
      <MessageTextContent
        text={
          '[Audio](#media:sandbox%3A%2Fmnt%2Fdata%2Fclip.mp3) [Video](#media:sandbox%3A%2Fmnt%2Fdata%2Fmovie.mp4) [Traversal](#media:sandbox%3A%2Fmnt%2Fdata%2F..%2F..%2Fetc%2Fpasswd.mp3) [Nested](#media:%2573andbox%253A%252Fmnt%252Fdata%252Fnested.mp3) ![Markdown audio](sandbox:/mnt/data/markdown.mp3) <a href="#media:sandbox%3A%2Fmnt%2Fdata%2Fraw.mp3">Raw audio</a> <img src="sandbox:/mnt/data/raw.mp3" alt="Raw image" />'
        }
      />
    )

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(container.querySelector('audio, video, img[src], [src^="hermes-media:"], [src^="sandbox:"]')).toBeNull()
    expect(container.textContent).toContain('Nested')
    expect(container.textContent).toContain('Raw audio')
    expect(mint).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
  })

  it('rejects the exact embedded-tab preview href before mount-time local normalization', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    const { container } = render(<MessageTextContent text={'[Report](#preview:sand%09box%3A%2F..%2Fpackage.json)'} />)

    await new Promise(resolve => setTimeout(resolve, 50))

    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(mint).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
    expect(container.querySelector('button, audio, video, img[src]')).toBeNull()
  })

  it.each([
    ['media NBSP', '[X](#media:%C2%A0sandbox%3A%2Fmnt%2Fdata%2Fdiagram.png)'],
    ['preview NBSP', '[X](#preview:%C2%A0sandbox%3A%2Fmnt%2Fdata%2Freport.zip)'],
    ['media BOM', '[X](#media:%EF%BB%BFsandbox%3A%2Fmnt%2Fdata%2Fdiagram.png)'],
    ['preview ideographic space', '[X](#preview:%E3%80%80sandbox%3A%2Fmnt%2Fdata%2Freport.zip)'],
    ['nested media NBSP', '[X](#media:%25C2%25A0sandbox%253A%252Fmnt%252Fdata%252Fdiagram.png)'],
    ['nested preview NBSP', '[X](#preview:%25C2%25A0sandbox%253A%252Fmnt%252Fdata%252Freport.zip)']
  ])('rejects %s before any mount-time normalization or file route', async (_label, markdown) => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    const { container } = render(<MessageTextContent text={markdown} />)

    await new Promise(resolve => setTimeout(resolve, 100))

    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(mint).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
    expect(
      container.querySelector('button, audio, video, img[src], [src^="hermes-media:"], [src^="sandbox:"]')
    ).toBeNull()
    expect(container.textContent).toContain('X')
  })

  it.each([
    ['plain-file', '#media:sand%09box%3A%2F..%2Fpackage.json'],
    ['audio', '#media:sand%09box%3A%2F..%2Fclip.mp3']
  ])('rejects an embedded-tab #media %s sibling before cards or playback', async (_label, href) => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    const { container } = render(<MessageTextContent text={`[Report](${href})`} />)

    await new Promise(resolve => setTimeout(resolve, 50))

    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(mint).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
    expect(container.querySelector('button, audio, video, img[src]')).toBeNull()
  })

  it('rejects nested plain-file aliases before cards or local filesystem probes', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    const markdownHref = '#media:sandbox%253A%252Fmnt%252Fdata%252Fnested.zip'
    const rawHref = '#media:sandbox%253A%252Fmnt%252Fdata%252Fraw.zip'
    const { container } = render(
      <MessageTextContent text={`[Nested](${markdownHref}) <a href="${rawHref}">Raw nested</a>`} />
    )

    await new Promise(resolve => setTimeout(resolve, 50))

    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(container.querySelector('button')).toBeNull()
    expect(mint).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
  })

  it('preserves a direct plain-file sandbox media href as an explicit-click card only', async () => {
    $connection.set({ mode: 'local', profile: 'default' } as never)
    render(<MessageTextContent text={'[Report](#media:sandbox%3A%2Fmnt%2Fdata%2Freport.zip)'} />)

    expect(await screen.findByRole('button', { name: 'Open preview' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy()
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(mint).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
  })

  it.each(['mp3', 'mp4', 'png'])('fails closed for malformed nested sandbox .%s media', async extension => {
    const href = `#media:sandbox%253A%252FDIR%252Fbad%25Gname%252Fclip.${extension}`
    const { container } = render(<MessageTextContent text={`[Malformed](${href})`} />)

    await new Promise(resolve => setTimeout(resolve, 50))

    expect(container.querySelector('audio, video, img[src], [src^="hermes-media:"], [src^="sandbox:"]')).toBeNull()
    expect(mint).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
    expect(mediaPathFromMarkdownHref(href)).toBeNull()
  })

  it('preserves a clean wrapped plain-file explicit-click card without automatic reads', async () => {
    const wrapped = '\x60sandbox:/mnt/data/report.zip\x60'
    const { container } = render(
      <MessageTextContent text={`[Wrapped report](#media:${encodeURIComponent(wrapped)})`} />
    )

    expect(await screen.findByRole('button', { name: 'Open preview' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy()
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(container.querySelector('audio, video, img[src]')).toBeNull()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(mint).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
  })

  it.each(['mp3', 'mp4', 'png'])('rejects a clean wrapped automatic sandbox .%s route', async extension => {
    const wrapped = `\x60sandbox:/mnt/data/clip.${extension}\x60`
    const { container } = render(<MessageTextContent text={`[Wrapped media](#media:${encodeURIComponent(wrapped)})`} />)

    await new Promise(resolve => setTimeout(resolve, 100))

    expect(
      container.querySelector('button, audio, video, img[src], [src^="hermes-media:"], [src^="sandbox:"]')
    ).toBeNull()
    expect(normalizePreviewTarget).not.toHaveBeenCalled()
    expect(mint).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    expect(readFileDataUrl).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(saveGatewayFile).not.toHaveBeenCalled()
  })

  it('preserves an explicit-click sandbox file card without automatic playback or reads', async () => {
    const { container } = render(<MessageTextContent text={'[Linked audio](sandbox:/mnt/data/linked.mp3)'} />)

    expect(await screen.findByRole('button', { name: 'Open preview' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(container.querySelector('audio, video, img[src]')).toBeNull()
    expect(mint).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
  })
})
