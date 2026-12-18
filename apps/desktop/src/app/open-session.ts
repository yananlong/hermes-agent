/**
 * One door for "open this session" — every surface (sidebar, ⌘K, notifications,
 * session switcher, refs, cron/artifacts) goes through here so a chat that's
 * already a tile (or the main tab) is JUMPED TO instead of yanked into main.
 *
 * Intents:
 *   - `in-place` (sidebar click / Enter) — focus existing tile/main if on
 *     screen; else load into main (same as the left sessions sidebar).
 *   - `stack` (⌘K, notifications — anything that opens a chat from outside the
 *     workspace) — like `tab`, but may spend main or an open blank draft tab
 *     when either is empty.
 *   - `tab` (⌘/⌃-click / ⌘-Enter / session refs) — focus if already on screen,
 *     else open as a stacked session tab (never steals main from under you).
 *   - `window` (⇧⌘-click) — pop into its own window; falls back to `tab` when
 *     the bridge has no session-window support.
 */
import type { WorkspaceMode } from '@/contrib/types'
import { clearStaleBrowserProfileSearch, sessionRouteOwnerForWindow } from '@/lib/browser-session-url'
import { $activeSessionId, $selectedStoredSessionId, markSessionRead, requestSessionResume } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { noteUserSessionOpen } from '@/store/session-open-intent'
import { canOpenSessionOwner } from '@/store/session-owner-open'
import type { SessionProfileRoute } from '@/store/session-request-router'
import {
  $sessionTiles,
  focusedSessionNeedsRoute,
  focusedSessionWorkspaceScope,
  focusOpenSession,
  frontMainIfSelected,
  openSessionTile,
  patchSessionTile,
  reuseBlankDraftTile,
  sessionTileDelegate,
  setSessionTileWorkspaceScope
} from '@/store/session-states'
import { $sessionListSpansProfiles } from '@/store/shell-policy'
import { canOpenSessionWindow, openSessionInNewWindow } from '@/store/windows'

import { $workspaceIsPage, sessionRoute } from './routes'
import { noteSessionVisit } from './shell/session-history'

export type OpenSessionIntent = 'in-place' | 'main' | 'stack' | 'tab' | 'window'

export type OpenSessionNavigate = (to: string, options?: { replace?: boolean; state?: unknown }) => void

export interface OpenSessionWorkspaceScope {
  ownerRoute?: SessionProfileRoute
  workspaceMode: WorkspaceMode
  workspaceOwnerKey?: string
  workspaceTabTitle?: string
}

/**
 * Is the main tab holding a conversation worth preserving?
 *
 * A loaded chat may still be mid-turn, so replacing it with something else
 * throws away work the user can see. A blank draft has nothing to lose, which
 * is what lets the sidebar "+" and a `stack` open take the cheaper main path
 * instead of stacking a tab nobody asked for.
 */
export function mainChatOccupied(activeSessionId: null | string, selectedStoredSessionId: null | string): boolean {
  return Boolean(activeSessionId || selectedStoredSessionId)
}

/** Read modifiers the way session rows do — meta OR ctrl for tab, +shift for
 *  window. `base` is what an unmodified select means for the caller: the
 *  sidebar spends main (`in-place`), a palette-style open doesn't (`stack`). */
export function openSessionIntentFromModifiers(
  event?: null | { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
  base: OpenSessionIntent = 'in-place'
): OpenSessionIntent {
  if (!event) {
    return base
  }

  const mod = Boolean(event.metaKey || event.ctrlKey)

  if (mod && event.shiftKey) {
    return 'window'
  }

  if (mod) {
    return 'tab'
  }

  return base
}

/** Every door that opens a saved chat from a picker-like surface (the /resume
 * overlay, ⌘K session search, an artifact's "open chat") preserves the
 * workspace of the tab the user acted from. `intent` is the caller's unmodified
 * meaning (`in-place` for the overlay and artifacts, `stack` for ⌘K, or the
 * ⌘/⇧⌘ modifier result); a Bot-scoped `in-place` becomes `stack` so the chat
 * lands in the Bot tab instead of the Sessions main. */
export function openSessionFromPicker(
  storedSessionId: string,
  navigate: OpenSessionNavigate,
  intent: OpenSessionIntent = 'in-place'
): void {
  const workspaceScope = focusedSessionWorkspaceScope()
  const resolved = workspaceScope.workspaceMode === 'bots' && intent === 'in-place' ? 'stack' : intent
  const alreadyOpenTile = $sessionTiles.get().some(tile => tile.storedSessionId === storedSessionId)
  const alreadyMain = !alreadyOpenTile && $selectedStoredSessionId.get() === storedSessionId

  const opensTile =
    !alreadyMain &&
    resolved !== 'main' &&
    resolved !== 'window' &&
    (alreadyOpenTile ||
      resolved === 'tab' ||
      (resolved === 'stack' &&
        (Boolean(workspaceScope.workspaceMode === 'bots') ||
          mainChatOccupied($activeSessionId.get(), $selectedStoredSessionId.get()))))

  // A picker click is an explicit reselect. Main reselects need the same
  // resume request as a sidebar click when the route itself does not change.
  // Tile reselects refresh through the tile's own attach path; sending their id
  // through the main route queue leaves an unconsumed request for a later chat.
  if (!opensTile && resolved !== 'window') {
    requestSessionResume(storedSessionId)
  }

  openSession(storedSessionId, navigate, resolved, workspaceScope)

  if (opensTile && alreadyOpenTile) {
    void sessionTileDelegate()
      ?.resumeTile(storedSessionId, { refreshTranscript: true })
      .then(runtimeId => patchSessionTile(storedSessionId, { error: undefined, runtimeId }))
      .catch(error =>
        patchSessionTile(storedSessionId, {
          error: error instanceof Error ? error.message : String(error)
        })
      )
  }
}

/**
 * @param navigate Required for `in-place` (route into main when not on screen).
 *   `tab` / `window` route nothing themselves, and their state-only visit entry
 *   is recorded through the window's live router navigator
 *   (`useSessionHistoryReplay`), so a caller outside the router may pass a no-op.
 */
function navigateToMainSession(
  storedSessionId: string,
  navigate: OpenSessionNavigate,
  ownerRoute: SessionProfileRoute | undefined,
  needsRoute: boolean,
  syncUrl: boolean
): void {
  if (needsRoute) {
    navigate(sessionRoute(storedSessionId, sessionRouteOwnerForWindow(ownerRoute)))
  }

  if (syncUrl) {
    clearStaleBrowserProfileSearch(ownerRoute)
  }
}

/** Promote a closed tile into main while carrying its owning route into the URL
 *  and clearing any stale top-level `?profile=` query parameter. */
export function promoteSessionToMain(
  storedSessionId: string,
  navigate: OpenSessionNavigate,
  ownerRoute?: SessionProfileRoute
): void {
  navigateToMainSession(storedSessionId, navigate, ownerRoute, true, true)
}

export function openSession(
  storedSessionId: string,
  navigate: OpenSessionNavigate,
  intent: OpenSessionIntent = 'in-place',
  workspaceScope: OpenSessionWorkspaceScope = { workspaceMode: 'sessions' }
): void {
  if (!storedSessionId) {
    return
  }

  const popOut = intent === 'window' && canOpenSessionWindow()

  // A separate window has its own caches: the redesign's cross-profile list must
  // not touch a same-ID local row or tile while opening its other-owner twin
  // there. Classic marks the row read here first, as main does.
  if (popOut && $sessionListSpansProfiles.get()) {
    void openSessionInNewWindow(storedSessionId, { ownerRoute: workspaceScope.ownerRoute })

    return
  }

  if (!canOpenSessionOwner(storedSessionId, workspaceScope.ownerRoute)) {
    return
  }

  // Any explicit open/focus means the user has seen the finished-turn marker.
  // Must run BEFORE the focus short-circuits below: clicking a session that is
  // already on screen (open tile, or the main session) would otherwise return
  // at focusOpenSession and never clear its unread dot.
  markSessionRead(storedSessionId)
  setSessionTileWorkspaceScope(storedSessionId, workspaceScope)

  if (popOut) {
    void openSessionInNewWindow(storedSessionId, { ownerRoute: workspaceScope.ownerRoute })

    return
  }

  const botWorkspaceScope = workspaceScope.workspaceMode === 'bots' ? workspaceScope : undefined

  // No pop-out support → treat like a new tab.
  let resolved: OpenSessionIntent = intent === 'window' ? 'tab' : intent

  // A chat opened in this window: the launch restore must not close it.
  noteUserSessionOpen()

  // A tab focus does not change the route, so it leaves no entry of its own.
  // Capture the chat the window was working in: only an open that moves that
  // focus is a visit worth recording (`noteSessionVisit` skips a re-select).
  const focusBefore = $focusedStoredSessionId.get()

  if (resolved === 'main') {
    // Canonical relationship chats explicitly own the main workspace. Route
    // even when the session is already open as a tile; resumeSession removes
    // that redundant tile when the main surface binds.
    navigateToMainSession(storedSessionId, navigate, workspaceScope.ownerRoute, true, true)

    return
  }

  // A `stack` open arrives from outside the workspace, so unlike a sidebar
  // click it can't assume main is spendable: it behaves like `tab`, except main
  // IS fair game while it's only a blank draft, and an already-open blank draft
  // tab is spent before a new one is stacked.
  let spendBlankDraft = false

  if (resolved === 'stack') {
    // A Bot-scoped picker is already inside a session tab, so its blank draft
    // is the surface the user expects `/resume` to replace. Main may be empty
    // or hidden behind the Bots workspace; treating that as an in-place open
    // routes the saved chat elsewhere while leaving the visible blank tab
    // active. Force the tab path so it first focuses an existing target, then
    // spends the scoped blank draft before stacking a new tab.
    spendBlankDraft =
      Boolean(botWorkspaceScope) || mainChatOccupied($activeSessionId.get(), $selectedStoredSessionId.get())
    resolved = spendBlankDraft ? 'tab' : 'in-place'
  }

  if (resolved === 'tab') {
    // Already on screen? Front it. openSessionTile would no-op on main without
    // focusing, or try to relocate an existing tile — neither is right for a
    // soft "open beside" link.
    const focused = focusOpenSession(storedSessionId, workspaceScope)

    if (focused) {
      noteSessionVisit(navigate, storedSessionId, workspaceScope, { before: focusBefore, focused })

      navigateToMainSession(
        storedSessionId,
        navigate,
        workspaceScope.ownerRoute,
        focusedSessionNeedsRoute(focused, $workspaceIsPage.get()),
        focused === 'main'
      )

      return
    }

    // Nothing to jump to, but an open tab may still be an empty "New session" —
    // that's the tab the user would have typed into, so spend it rather than
    // stacking a second blank one beside it.
    if (
      spendBlankDraft &&
      reuseBlankDraftTile(storedSessionId, workspaceScope)
    ) {
      noteSessionVisit(navigate, storedSessionId, workspaceScope, { before: focusBefore, focused: 'tile' })

      return
    }

    openSessionTile(storedSessionId, 'center', undefined, undefined, workspaceScope)

    focusOpenSession(storedSessionId, workspaceScope)
    noteSessionVisit(navigate, storedSessionId, workspaceScope, { before: focusBefore, focused: 'tile' })

    return
  }

  // Already on screen (open tile, or the main session)? Jump to its tab;
  // otherwise load it into main. From a full page (artifacts, skills, …) a
  // `'main'` hit still has to route back: fronting the workspace tab alone
  // leaves the page showing.
  const focused = focusOpenSession(storedSessionId, workspaceScope)

  noteSessionVisit(navigate, storedSessionId, workspaceScope, { before: focusBefore, focused })

  navigateToMainSession(
    storedSessionId,
    navigate,
    workspaceScope.ownerRoute,
    focusedSessionNeedsRoute(focused, $workspaceIsPage.get()),
    !focused || focused === 'main'
  )

  // The target may also be the chat MAIN already holds — a Bot Mode roster
  // click whose owner lost its tile (closing main promoted a neighbour tile
  // into the workspace pane). focusOpenSession declined the 'main' hit for the
  // Bot scope because a Bot tab for the same stored id must stay mintable, and
  // the navigate above changed nothing (the route already points there), so
  // front the pane here — or a zone parked on another bot's tile leaves the
  // click looking dead (#125899).
  if (!focused) {
    frontMainIfSelected(storedSessionId)
  }
}
