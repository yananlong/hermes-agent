import '@/app/redesign/tokens/index.css'
import '@/styles.css'
import '@/app/redesign/portal-composer.css'
import '@/app/redesign/portal-controls.css'

import { useStore } from '@nanostores/react'
import { atom, computed } from 'nanostores'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'

import { type SessionView, SessionViewProvider } from '@/app/chat/session-view'
import { CodexSubagentSection } from '@/components/assistant-ui/tool/codex-subagent-activity'
import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { group, split } from '@/components/pane-shell/tree/model'
import { $layoutTree } from '@/components/pane-shell/tree/store'
import { ContribRender } from '@/contrib/react/boundary'
import { $registryVersion, registry } from '@/contrib/registry'
import { I18nProvider } from '@/i18n'
import type { ChatMessage } from '@/lib/chat-messages'
import type { CodexSubagentActivityRow } from '@/lib/codex-subagent-activity'
import { $shellChoice } from '@/store/shell-variant'
import { setSubagentDestination } from '@/store/subagent-destination'

const portal = new URLSearchParams(window.location.search).get('shell') !== 'classic'
const sessionId = 'roster-parent'

if (portal) document.documentElement.dataset.shell = 'portal'
document.documentElement.dataset.hermesDesktopHost = 'browser'
$shellChoice.set(portal)
$layoutTree.set(split('row', [group(['sessions']), group(['workspace']), group(['portal-overview', 'files'])]))
registry.register({
  area: 'panes',
  data: { placement: 'right', uncloseable: true },
  id: 'portal-overview',
  render: () => null
})
setSubagentDestination('panel')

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

const $panes = computed([$registryVersion], () =>
  registry.getArea('panes').filter(pane => pane.id.startsWith('plugin-workspace:hermes:subagent:codex'))
)

function child(number: number): CodexSubagentActivityRow {
  return { indexed: true, activity: { agentThreadId: `child-${number}`, model: `model-${number}` } }
}

function Fixture() {
  const panes = useStore($panes)
  const [activities, setActivities] = useState(() => Array.from({ length: 71 }, (_, index) => child(index + 1)))

  return (
    <I18nProvider configClient={null} initialLocale="en">
      <SessionViewProvider value={view}>
        <div className="flex gap-4 p-4">
          <div className="w-[480px]" data-slot="composer-status-stack">
            <CodexSubagentSection activities={activities} ownerStoredSessionId={sessionId} sessionId={sessionId} />
            <button onClick={() => setActivities(rows => [...rows, child(72)])} type="button">
              Add fixture child
            </button>
          </div>
          <aside className="flex h-[420px] w-[400px] flex-col overflow-hidden border" data-testid="tool-panel">
            <PaneVisibleContext.Provider value={false}>
              {panes.map(pane => (pane.render ? <ContribRender key={pane.id} render={pane.render} /> : null))}
            </PaneVisibleContext.Provider>
          </aside>
        </div>
        <output data-testid="panes">{JSON.stringify(panes.map(pane => pane.id))}</output>
      </SessionViewProvider>
    </I18nProvider>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
