import '@/app/redesign/tokens/index.css'
import '@/styles.css'
import '@/app/redesign/portal-composer.css'
import '@/app/redesign/portal-controls.css'

import { useStore } from '@nanostores/react'
import { atom, computed } from 'nanostores'
import { createRoot } from 'react-dom/client'

import { SubagentSection } from '@/app/chat/composer/status-stack/subagent-section'
import { type SessionView, SessionViewProvider } from '@/app/chat/session-view'
import { CodexSubagentSection } from '@/components/assistant-ui/tool/codex-subagent-activity'
import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { group, split } from '@/components/pane-shell/tree/model'
import { $layoutTree, closeTreePane } from '@/components/pane-shell/tree/store'
import { $registryVersion, registry } from '@/contrib/registry'
import { I18nProvider } from '@/i18n'
import type { ChatMessage } from '@/lib/chat-messages'
import { $shellChoice } from '@/store/shell-variant'
import { setSubagentDestination } from '@/store/subagent-destination'
import { upsertSubagent } from '@/store/subagents'

const params = new URLSearchParams(window.location.search)
const portal = params.get('shell') !== 'classic'
const codex = params.get('kind') === 'codex'
const locale = params.get('locale') ?? 'en'
const sessionId = 'narrow-parent'
const childId = codex ? 'narrow-codex-child' : 'narrow-native-child'
const paneId = `plugin-workspace:hermes:subagent:${codex ? 'codex' : 'native'}:${childId}`

if (portal) {
  document.documentElement.dataset.shell = 'portal'
}
document.documentElement.dataset.hermesDesktopHost = 'browser'
$shellChoice.set(portal)
$layoutTree.set(split('row', [group(['sessions']), group(['workspace']), group(['portal-overview', 'files'])]))
registry.register({
  area: 'panes',
  data: { placement: 'right', uncloseable: true },
  id: 'portal-overview',
  render: () => null
})
setSubagentDestination('card')
upsertSubagent(sessionId, {
  child_session_id: childId,
  goal: 'Native child',
  status: 'completed',
  subagent_id: childId
})

const view: SessionView = {
  kind: 'primary',
  $runtimeId: atom(sessionId),
  $storedId: atom(sessionId),
  $transcriptStoredId: atom(sessionId),
  $messages: atom<ChatMessage[]>([]),
  $busy: atom(false),
  $awaitingResponse: atom(false),
  $messagesEmpty: atom(true),
  $lastVisibleIsUser: atom(false),
  $turnStartedAt: atom<null | number>(null),
  $cwd: atom(''),
  $model: atom(''),
  $provider: atom(''),
  $fast: atom(false),
  $reasoningEffort: atom(''),
  $reasoningEffortPending: atom(false),
  $reasoningEffortWire: atom('')
}

const $panes = computed([$registryVersion], () => registry.getArea('panes'))

function Fixture() {
  const panes = useStore($panes)
  const paneOpen = panes.some(pane => pane.id === paneId)

  return (
    <I18nProvider configClient={null} initialLocale={locale}>
      <SessionViewProvider value={view}>
        <PaneVisibleContext.Provider value={false}>
          <div
            className="flex flex-col overflow-hidden"
            data-slot="composer-status-stack"
            data-testid="tray"
            style={{ width: 198 }}
          >
            <div className="mx-2 flex min-h-0 flex-col overflow-hidden border">
              <div className="min-h-0 overflow-y-auto" data-testid="tray-scroll">
                {codex ? (
                  <CodexSubagentSection
                    activities={[{ activity: { agentThreadId: childId, kind: 'completed' } }]}
                    sessionId={sessionId}
                  />
                ) : (
                  <SubagentSection defaultCollapsed={false} sessionId={sessionId} />
                )}
              </div>
            </div>
          </div>
          <output data-pane-ids={panes.map(pane => pane.id).join(',')} data-testid="pane-state">
            {paneOpen ? 'open' : 'closed'}
          </output>
          <button onClick={() => closeTreePane(paneId)} type="button">
            Close fixture pane
          </button>
        </PaneVisibleContext.Provider>
      </SessionViewProvider>
    </I18nProvider>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
