import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiRequestConnection, setApiRequestProfile, setSessionOwnerResolver } from '@/api/client'
import type { HermesApiRequest, HermesConnection } from '@/global'
import { setAlwaysExternalLinks } from '@/store/external-links'
import { $previewTabs } from '@/store/preview'
import { $connection } from '@/store/session'

import { LocalFilePreview, MarkdownPreview } from './preview-file'

// Behavior tests for the .md file preview renderer: input markdown goes
// through normalizeFilePreviewMath -> Streamdown (+ KaTeX math plugin) and must
// come out as real rendered elements, matching what the chat transcript
// renderer produces. Guards the regression where the preview was a bare
// Streamdown pass with no math plugin and no table/img/a components.
describe('MarkdownPreview', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders block and inline math through KaTeX', () => {
    // KaTeX marks its output; raw "$" delimiters must be gone.
    const { container } = render(
      <MarkdownPreview
        text={'Formula:\n\n$$\nx = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}\n$$\n\nInline $a^2 + b^2 = c^2$ too.'}
      />
    )

    expect(container.querySelector('.katex')).not.toBeNull()
    expect(screen.queryByText(/\$\$/)).toBeNull()
  })

  it('renders GFM tables with header and body cells', () => {
    const { container } = render(<MarkdownPreview text={'| h1 | h2 |\n| --- | --- |\n| a | b |'} />)

    const table = container.querySelector('table')
    expect(table).not.toBeNull()
    expect(table?.querySelector('thead th')?.textContent).toBe('h1')
    expect(table?.querySelector('tbody td')?.textContent).toBe('a')
  })

  it('renders images with alt text', () => {
    const { container } = render(<MarkdownPreview text={'![a chart](https://example.com/chart.png)'} />)

    const img = container.querySelector('img')
    expect(img?.getAttribute('alt')).toBe('a chart')
    expect(img?.getAttribute('src')).toBe('https://example.com/chart.png')
  })

  it('opens an https link in the in-app browser instead of a blank window', async () => {
    $previewTabs.set([])
    setAlwaysExternalLinks(false)
    render(<MarkdownPreview text={'[docs](https://example.com/docs)'} />)

    const anchor = screen.getByRole('link', { name: 'docs' })
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })

    anchor.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)

    await waitFor(() => {
      expect(
        $previewTabs.get().some(tab => tab.target.kind === 'url' && tab.target.url === 'https://example.com/docs')
      ).toBe(true)
    })
  })

  it('scrolls a table-of-contents link to its heading without changing the app route', () => {
    $previewTabs.set([])

    const hash = window.location.hash
    const scroll = vi.fn()

    HTMLElement.prototype.scrollIntoView = scroll

    const { container } = render(
      <MarkdownPreview text={'## Managed Tiered KV Cache\n\n[jump](#managed-tiered-kv-cache)'} />
    )

    const heading = container.querySelector('#managed-tiered-kv-cache')

    expect(heading?.tagName).toBe('H2')
    fireEvent.click(screen.getByRole('link', { name: 'jump' }))
    expect(scroll).toHaveBeenCalledTimes(1)
    expect(window.location.hash).toBe(hash)
    expect($previewTabs.get()).toEqual([])
  })

  it('scrolls to a heading whose TOC link uses a different Unicode normalization', () => {
    const scroll = vi.fn()

    HTMLElement.prototype.scrollIntoView = scroll

    render(<MarkdownPreview text={'## \u30D3\n\n[jump](#\u30D2\u3099)'} />)

    fireEvent.click(screen.getByRole('link', { name: 'jump' }))
    expect(scroll).toHaveBeenCalledTimes(1)
  })

  it('opens a relative markdown link as the sibling file', async () => {
    $previewTabs.set([])
    render(<MarkdownPreview filePath="/vault/notes/index.md" text={'[next](../other.md)'} />)

    fireEvent.click(screen.getByRole('link', { name: 'next' }))

    await waitFor(() => {
      expect($previewTabs.get().some(tab => tab.target.kind === 'file' && tab.target.path === '/vault/other.md')).toBe(
        true
      )
    })
  })

  it('does not navigate a scriptable link', () => {
    $previewTabs.set([])

    const { container } = render(<MarkdownPreview text={'[bad](javascript:alert(1))'} />)

    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
    expect($previewTabs.get()).toEqual([])
  })
})

// Regression for audit finding F6: a direct sandbox-alias text preview (e.g.
// sandbox:/mnt/data/notes.md) reads through the owner-aware route, but no
// owner-aware sandbox WRITE route exists — writeDesktopFileText fails closed
// on the raw alias. The preview must therefore be read-only: Edit/Save is not
// offered. The guard is the shared hasSandboxPreviewScheme check at the
// canEdit decision, so ordinary local/remote files keep their editing controls
// (control case below; full edit flows live in preview-file-rename-save.test.tsx
// and preview-file-save-scope.test.tsx).
describe('LocalFilePreview sandbox-alias edit gating', () => {
  const reads: string[] = []

  beforeEach(() => {
    reads.length = 0

    const files: Record<string, string> = {
      '/mnt/data/notes.md': '# Sandbox note\n\nsandbox note body',
      '/workspace/notes.md': '# Workspace note\n\nworkspace note body'
    }

    vi.stubGlobal('hermesDesktop', {
      api: async (request: HermesApiRequest) => {
        if (request.path.startsWith('/api/fs/read-text?')) {
          const url = new URL(request.path, 'http://localhost')
          const path = url.searchParams.get('path') || ''
          const sessionId = url.searchParams.get('session_id')

          reads.push(sessionId ? `${path} (session ${sessionId})` : path)

          const text = files[path]

          if (text === undefined) {
            throw new Error(`404: Path not found: ${path}`)
          }

          return { binary: false, path, text, truncated: false }
        }

        if (request.path.startsWith('/api/fs/git-root?')) {
          return { root: null }
        }

        throw new Error(`Unexpected request: ${request.path}`)
      }
    })

    const connection = { connectionId: 'gateway-a', mode: 'remote', profile: 'default' } as HermesConnection

    $connection.set(connection)
    setApiRequestConnection(connection.connectionId ?? null)
    setApiRequestProfile(connection.profile ?? null)
    setSessionOwnerResolver(id => (id === 'sess-sandbox' ? { connectionId: 'gateway-a', profile: 'default' } : null))
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    setSessionOwnerResolver(null)
    $connection.set(null)
    setApiRequestConnection(null)
    setApiRequestProfile(null)
  })

  it('offers no Edit action for a direct sandbox-alias text preview read through the owner-aware route', async () => {
    render(
      <LocalFilePreview
        reloadKey={0}
        sessionId="sess-sandbox"
        target={{
          kind: 'file',
          label: 'notes.md',
          language: 'markdown',
          path: 'sandbox:/mnt/data/notes.md',
          previewKind: 'text',
          source: 'sandbox:/mnt/data/notes.md',
          transient: true,
          url: 'sandbox:/mnt/data/notes.md'
        }}
      />
    )

    // The read side of the finding is intact: the owner-aware route resolves
    // the alias to the agent-host path and names the owning session.
    await screen.findByText('sandbox note body')
    expect(reads).toEqual(['/mnt/data/notes.md (session sess-sandbox)'])

    // Read-only: with no Edit action, Save (which would fail closed on the raw
    // alias) is unreachable.
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  })

  it('still offers Edit for an ordinary remote file preview (control)', async () => {
    render(
      <LocalFilePreview
        reloadKey={0}
        target={{
          kind: 'file',
          label: 'notes.md',
          language: 'markdown',
          path: '/workspace/notes.md',
          previewKind: 'text',
          source: '/workspace/notes.md',
          url: 'file:///workspace/notes.md'
        }}
      />
    )

    await screen.findByText('workspace note body')
    expect(reads).toEqual(['/workspace/notes.md'])
    expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy()
  })
})
