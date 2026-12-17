import { useStore } from '@nanostores/react'
import type { WebglAddon } from '@xterm/addon-webgl'
import type { Terminal } from '@xterm/xterm'
import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'

import {
  $terminalFontFamily,
  $terminalFontSize,
  applyTerminalFont,
  normalizeTerminalFontSize,
  resolveTerminalFontFamily,
  scaledTerminalFontSize
} from './terminal-font'
import { redrawAllTerminals } from './terminals'

interface TerminalFontControllerOptions {
  fitRef: RefObject<(() => void) | null>
  termRef: RefObject<Terminal | null>
  webglRef: RefObject<WebglAddon | null>
}

/**
 * Share profile-backed font state across user and agent terminals. The owner
 * flips mountedRef only after term.open(); before then, its mount path reads
 * the latest refs and warms that family at its configured size.
 */
export function useTerminalFontController({ fitRef, termRef, webglRef }: TerminalFontControllerOptions) {
  const configured = useStore($terminalFontFamily)
  const configuredSize = useStore($terminalFontSize)
  const fontFamily = resolveTerminalFontFamily(configured)
  const fontSize = normalizeTerminalFontSize(configuredSize)
  const latestFontFamilyRef = useRef(fontFamily)
  const latestFontSizeRef = useRef(fontSize)
  const mountedRef = useRef(false)
  const generationRef = useRef(0)

  latestFontFamilyRef.current = fontFamily
  latestFontSizeRef.current = fontSize

  useEffect(() => {
    const term = termRef.current

    if (!mountedRef.current || !term) {
      return
    }

    // Zoom composes with the configured size: apply the scaled value so a
    // settings change under an active Webapp UI scale keeps perceived size
    // instead of resetting the pane to the unscaled configured size.
    const nextSize = scaledTerminalFontSize()

    if (term.options.fontFamily === fontFamily && term.options.fontSize === nextSize) {
      return
    }

    const generation = ++generationRef.current
    let cancelled = false

    void applyTerminalFont({
      clearTextureAtlas: () => webglRef.current?.clearTextureAtlas(),
      fit: () => fitRef.current?.(),
      fontFamily,
      fontSize: nextSize,
      isCurrent: () => !cancelled && generationRef.current === generation,
      term
    }).then(applied => {
      if (applied) {
        // Font is an atlas-share key. Fan out only after the asynchronous warm
        // and this terminal's atlas clear, so sibling models rebuild against
        // the new shared glyph pages. Include this terminal in the redraw:
        // coalesced changes from multiple panes must not skip a cleared atlas.
        redrawAllTerminals()
      }
    })

    return () => {
      cancelled = true
    }
  }, [fitRef, fontFamily, fontSize, termRef, webglRef])

  useEffect(() => {
    let frame = 0
    let settleFrame = 0

    const cancelFrames = () => {
      if (frame) {
        cancelAnimationFrame(frame)
        frame = 0
      }

      if (settleFrame) {
        cancelAnimationFrame(settleFrame)
        settleFrame = 0
      }
    }

    const syncFontSize = () => {
      frame = 0
      const term = termRef.current

      if (!mountedRef.current || !term) {
        return
      }

      const nextSize = scaledTerminalFontSize()

      if (term.options.fontSize === nextSize) {
        return
      }

      term.options.fontSize = nextSize

      fitRef.current?.()
      // Font size is part of the shared WebGL glyph atlas key; rebuild every
      // live terminal so none draw from invalidated pages (see redrawAllTerminals).
      redrawAllTerminals()

      // Refit once more on the following frame after Blink settles the
      // counter-zoomed host and PersistentTerminal's updated overlay bounds.
      settleFrame = requestAnimationFrame(() => {
        settleFrame = 0

        if (!mountedRef.current || !termRef.current) {
          return
        }

        fitRef.current?.()
        redrawAllTerminals()
      })
    }

    const unsubscribe = window.hermesDesktop?.zoom?.onChanged?.(() => {
      cancelFrames()
      frame = requestAnimationFrame(syncFontSize)
    })

    return () => {
      unsubscribe?.()
      cancelFrames()
    }
  }, [fitRef, termRef])

  return { latestFontFamilyRef, latestFontSizeRef, mountedRef }
}
