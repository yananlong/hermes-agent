// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  $terminalFontFamily,
  $terminalFontSize,
  DEFAULT_TERMINAL_FONT_SIZE,
  setTerminalFontFamilyFromConfig,
  setTerminalFontSizeFromConfig
} from './terminal-font'
import { useTerminalFontController } from './use-terminal-font'

const mocks = vi.hoisted(() => ({ redrawAllTerminals: vi.fn() }))

vi.mock('./terminals', () => ({ redrawAllTerminals: mocks.redrawAllTerminals }))

describe('useTerminalFontController', () => {
  afterEach(() => {
    setTerminalFontFamilyFromConfig('')
    setTerminalFontSizeFromConfig(DEFAULT_TERMINAL_FONT_SIZE)
    mocks.redrawAllTerminals.mockClear()
    window.document.documentElement.style.removeProperty('--browser-ui-scale')
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
    vi.restoreAllMocks()
  })

  it('repaints and refits an already-mounted xterm when profile font settings change', async () => {
    const term = {
      options: { fontFamily: 'fallback', fontSize: 11 },
      refresh: vi.fn(),
      rows: 18
    }

    const fit = vi.fn()

    const clearTextureAtlas = vi.fn()

    const refs = {
      fitRef: { current: fit },
      termRef: { current: term },
      webglRef: { current: { clearTextureAtlas } }
    }

    const { result } = renderHook(() =>
      useTerminalFontController(refs as unknown as Parameters<typeof useTerminalFontController>[0])
    )

    result.current.mountedRef.current = true
    act(() => {
      $terminalFontFamily.set('MesloLGS NF')
      $terminalFontSize.set(16)
    })

    await waitFor(() => {
      expect(term.options.fontFamily).toContain('MesloLGS NF')
      expect(term.options.fontSize).toBe(16)
      expect(mocks.redrawAllTerminals).toHaveBeenCalledOnce()
    })
    expect(fit).toHaveBeenCalledOnce()
    expect(clearTextureAtlas).toHaveBeenCalledOnce()
    expect(term.refresh).toHaveBeenCalledWith(0, 17)
    expect(mocks.redrawAllTerminals).toHaveBeenCalledWith()
    expect(clearTextureAtlas.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.redrawAllTerminals.mock.invocationCallOrder[0]
    )
  })

  it('applies a profile size change at the active Webapp UI scale', async () => {
    window.document.documentElement.style.setProperty('--browser-ui-scale', '1.25')

    const term = {
      options: { fontFamily: 'monospace', fontSize: 18.75 },
      refresh: vi.fn(),
      rows: 18
    }

    const fit = vi.fn()

    const refs = {
      fitRef: { current: fit },
      termRef: { current: term },
      webglRef: { current: { clearTextureAtlas: vi.fn() } }
    }

    const { result } = renderHook(() =>
      useTerminalFontController(refs as unknown as Parameters<typeof useTerminalFontController>[0])
    )
    result.current.mountedRef.current = true

    // Zoom composes with the setting: 16 under a 1.25 UI scale must land as 20, never as the
    // unscaled 16 the pane would then paint too small.
    act(() => $terminalFontSize.set(16))

    await waitFor(() => expect(term.options.fontSize).toBe(20))
    expect(fit).toHaveBeenCalled()
  })

  it('tracks the latest profile size before xterm mounts', () => {
    const refs = {
      fitRef: { current: vi.fn() },
      termRef: { current: null },
      webglRef: { current: null }
    }

    const { result } = renderHook(() =>
      useTerminalFontController(refs as unknown as Parameters<typeof useTerminalFontController>[0])
    )

    act(() => $terminalFontSize.set(20))

    expect(result.current.latestFontSizeRef.current).toBe(20)
  })

  it('applies shared size changes to every mounted terminal pane', async () => {
    const terminalRefs = Array.from({ length: 2 }, (_, index) => {
      const term = {
        options: { fontFamily: 'fallback', fontSize: 11 },
        refresh: vi.fn(),
        rows: 12 + index
      }

      const fit = vi.fn()

      const clearTextureAtlas = vi.fn()

      const refs = {
        fitRef: { current: fit },
        termRef: { current: term },
        webglRef: { current: { clearTextureAtlas } }
      }

      return { clearTextureAtlas, fit, refs, term }
    })

    const panes = terminalRefs.map(({ refs }) =>
      renderHook(() => useTerminalFontController(refs as unknown as Parameters<typeof useTerminalFontController>[0]))
    )

    panes.forEach(pane => {
      pane.result.current.mountedRef.current = true
    })
    act(() => $terminalFontSize.set(19))

    await waitFor(() => {
      terminalRefs.forEach(({ term }) => expect(term.options.fontSize).toBe(19))
    })

    terminalRefs.forEach(({ clearTextureAtlas, fit, term }, index) => {
      expect(fit).toHaveBeenCalledOnce()
      expect(clearTextureAtlas).toHaveBeenCalledOnce()
      expect(term.refresh).toHaveBeenCalledWith(0, 11 + index)
    })
    expect(mocks.redrawAllTerminals).toHaveBeenCalled()
    panes.forEach(pane => pane.unmount())
  })

  it('scales fontSize and refits when Webapp UI scale changes, while staying a no-op when scale is 1', async () => {
    let onZoomChanged: (() => void) | null = null
    ;(window as unknown as { hermesDesktop: unknown }).hermesDesktop = {
      zoom: {
        onChanged: vi.fn((callback: () => void) => {
          onZoomChanged = callback

          return () => {
            onZoomChanged = null
          }
        })
      }
    }

    const term = {
      // Already at the configured size: a scale-1 zoom event must leave it and the fit alone.
      options: { fontFamily: 'monospace', fontSize: DEFAULT_TERMINAL_FONT_SIZE },
      refresh: vi.fn(),
      rows: 18
    }

    const fit = vi.fn()

    const refs = {
      fitRef: { current: fit },
      termRef: { current: term },
      webglRef: { current: { clearTextureAtlas: vi.fn() } }
    }

    const { result } = renderHook(() =>
      useTerminalFontController(refs as unknown as Parameters<typeof useTerminalFontController>[0])
    )

    result.current.mountedRef.current = true

    // Native Desktop fires zoom.onChanged without setting --browser-ui-scale;
    // a pane already at the configured size must not refit.
    act(() => onZoomChanged?.())
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    expect(term.options.fontSize).toBe(DEFAULT_TERMINAL_FONT_SIZE)
    expect(fit).not.toHaveBeenCalled()

    // Webapp updates --browser-ui-scale to 1.25: fontSize scales to 18.75 and refits.
    window.document.documentElement.style.setProperty('--browser-ui-scale', '1.25')
    act(() => onZoomChanged?.())

    await waitFor(() => expect(term.options.fontSize).toBe(18.75))
    await waitFor(() => expect(fit).toHaveBeenCalledTimes(2))
  })
})
