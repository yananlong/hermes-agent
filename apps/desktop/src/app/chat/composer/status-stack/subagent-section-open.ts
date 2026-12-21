import { openDelegateSubagentPanel } from '@/components/assistant-ui/tool/delegate'
import type { DelegateRow } from '@/components/assistant-ui/tool/delegate-model'
import { openNativeSubagentPanel } from '@/components/assistant-ui/tool/native-subagent-panel'

interface OpenSubagentSectionPanelOptions {
  panelRows: readonly DelegateRow[]
  runtimeId: null | string
  singleNativeTarget: DelegateRow | undefined
  storedSessionId: null | string | undefined
  title: string
}

/** Open either the single native child or the complete delegation, with the captured owner identity. */
export function openSubagentSectionPanel({
  panelRows,
  runtimeId,
  singleNativeTarget,
  storedSessionId,
  title
}: OpenSubagentSectionPanelOptions): void {
  if (!runtimeId || panelRows.length === 0) {
    return
  }
  const owner = { runtimeId, storedSessionId: storedSessionId ?? null }
  if (singleNativeTarget) {
    if (!singleNativeTarget.sessionId) {
      return
    }
    openNativeSubagentPanel({
      childSessionId: singleNativeTarget.sessionId,
      goal: singleNativeTarget.goal,
      model: singleNativeTarget.model,
      owner,
      provider: singleNativeTarget.provider,
      reasoningEffort: singleNativeTarget.reasoningEffort,
      routeAuthoritative: singleNativeTarget.routeAuthoritative,
      routeFinal:
        singleNativeTarget.status === 'completed' ||
        singleNativeTarget.status === 'failed' ||
        singleNativeTarget.status === 'interrupted',
      subagentId: singleNativeTarget.subagentId ?? singleNativeTarget.id
    })
    return
  }

  openDelegateSubagentPanel({ owner, rows: panelRows, title })
}
