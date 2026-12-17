import { useStore } from '@nanostores/react'
import type { Location } from 'react-router'

import { useIntroUnlessHeld } from '@/app/discovery/held-exchange'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $introSplash } from '@/store/intro-splash'
import { $gatewaySwapTarget } from '@/store/profile'
import { $freshDraftReady, $introPersonality, $introSeed } from '@/store/session'
import { $sessionStates } from '@/store/session-states'
import { isAuxiliaryWindow } from '@/store/windows'
import type { SessionInfo } from '@/types/hermes'

import type { ComposerTarget } from './composer/focus'
import { shouldShowIntro } from './intro-visibility'
import { useChatLanding, useComposerLanding } from './landing'
import { isRouteSessionMismatch } from './route-session-state'
import type { SessionView } from './session-view'

interface ChatSurfacePresentationInput {
  /** The docked composer's target, which decides where a landing greeting points. */
  composerTarget: ComposerTarget
  /** A live gateway socket: the composer waits for one before it can send. */
  gatewayOpen: boolean
  introHoldsThread: boolean
  isPrimary: boolean
  location: Location
  /** The focused session has no rows yet, so the surface may be showing its landing. */
  messagesEmpty: boolean
  routedSessionId: null | string
  routedSessionView: boolean
  selectedSessionId: null | string
  sessions: SessionInfo[]
  setupChat: boolean
  view: SessionView
}

interface ChatSurfacePresentation {
  composerLanding: ReturnType<typeof useComposerLanding>
  landing: ReturnType<typeof useChatLanding>
  routeSessionMismatch: boolean
}

/**
 * Where this chat surface's intro and composer sit, and whether the route points
 * at a session the surface has not adopted yet.
 *
 * Both answers are render-time derivations of the route, the loaded rows and the
 * focused session's own slice; they live here so the view component's own body
 * stays the composition of the surface rather than the arithmetic behind it.
 */
export function useChatSurfacePresentation({
  composerTarget,
  gatewayOpen,
  introHoldsThread,
  isPrimary,
  location,
  messagesEmpty,
  routedSessionId,
  routedSessionView,
  selectedSessionId,
  sessions,
  setupChat,
  view
}: ChatSurfacePresentationInput): ChatSurfacePresentation {
  const activeSessionId = useStore(view.$runtimeId)
  const gatewaySwapTarget = useStore($gatewaySwapTarget)
  const freshDraftReady = useStore($freshDraftReady)
  const introPersonality = useStore($introPersonality)
  const introSeed = useStore($introSeed)
  const introSplash = useStore($introSplash)

  // The stored id of the chat whose transcript is painting: it trails the
  // selection across a switch, so a mismatch check on the selection alone would
  // read the old chat as the new one.
  const transcriptStoredSessionId = useStoreSelector($sessionStates, states =>
    activeSessionId ? (states[activeSessionId]?.storedSessionId ?? null) : null
  )

  // The URL points at a session the store hasn't loaded yet (sidebar / cmd-K /
  // direct nav). Derived in render so the swap reads instantly: the same frame
  // the id changes we drop the old transcript and show the loader, instead of
  // waiting for the resume effect (which paints a frame later) to clear them.
  const routeSessionMismatch = isPrimary
    ? isRouteSessionMismatch(routedSessionId, selectedSessionId, sessions, {
        activeRuntimeId: activeSessionId,
        contextSwitching: Boolean(gatewaySwapTarget),
        messagesEmpty,
        transcriptStoredSessionId
      })
    : false

  // The compact new-session pop-out skips the wordmark/tagline intro — it's a
  // scratch window, not the full-height empty state. The Appearance toggle
  // turns it off everywhere else.
  const showIntro = shouldShowIntro({
    activeSessionId,
    auxiliaryWindow: isAuxiliaryWindow(),
    enabled: introSplash,
    freshDraftReady,
    messagesEmpty,
    primary: isPrimary,
    routedSessionView,
    selectedSessionId
  })

  // A visitor's message held until sign up takes the new chat's landing (held-exchange.tsx).
  const introShown = useIntroUnlessHeld(showIntro, { primary: isPrimary, routed: routedSessionView })
  const landing = useChatLanding(introShown, introHoldsThread, setupChat, introPersonality, introSeed)
  const composerLanding = useComposerLanding(landing.centered, isPrimary, composerTarget, gatewayOpen)

  return { composerLanding, landing, routeSessionMismatch }
}
