import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useEffect } from 'react'

const $codexComposerSessions = atom<ReadonlyMap<string, number>>(new Map())

/** Track composer-owned Codex projections so transcript cards do not duplicate them. */
export function useCodexComposerActivity(sessionId: null | string, active: boolean): void {
  useEffect(() => {
    if (!sessionId || !active) {
      return
    }
    const next = new Map($codexComposerSessions.get())
    next.set(sessionId, (next.get(sessionId) ?? 0) + 1)
    $codexComposerSessions.set(next)

    return () => {
      const current = new Map($codexComposerSessions.get())
      const count = (current.get(sessionId) ?? 1) - 1
      if (count > 0) {
        current.set(sessionId, count)
      } else {
        current.delete(sessionId)
      }
      $codexComposerSessions.set(current)
    }
  }, [active, sessionId])
}

export function useCodexTranscriptActivityHidden(runtimeId: null | string): boolean {
  return useStore($codexComposerSessions).has(runtimeId ?? '')
}
