import { Button } from '@/components/ui/button'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { useI18n } from '@/i18n'
import type { SubagentDestination } from '@/store/subagent-destination'

interface SubagentDestinationControlProps {
  destination: SubagentDestination
  onChange: (value: SubagentDestination) => void
  onOpenPanel: () => void
  openDisabled?: boolean
}

/** The composer-local destination picker. It is deliberately beside the delegation shelf, not a
 *  hidden global flag: the choice and the explicit side-panel route are visible together. */
export function SubagentDestinationControl({
  destination,
  onChange,
  onOpenPanel,
  openDisabled = false
}: SubagentDestinationControlProps) {
  const { t } = useI18n()

  return (
    <div
      aria-label={t.statusStack.destination}
      className="flex shrink-0 items-center gap-1"
      data-slot="subagent-destination"
      role="group"
    >
      <SegmentedControl
        onChange={onChange}
        options={[
          { id: 'card', label: t.statusStack.card },
          { id: 'panel', label: t.statusStack.sidePanel },
          { id: 'both', label: t.statusStack.both }
        ]}
        sizing="content"
        value={destination}
      />
      <Button disabled={openDisabled} onClick={onOpenPanel} size="micro" type="button" variant="text">
        {t.statusStack.openPanel}
      </Button>
    </div>
  )
}
