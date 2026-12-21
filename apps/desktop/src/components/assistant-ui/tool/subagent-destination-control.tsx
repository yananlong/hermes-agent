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
      className="flex min-w-0 max-w-full flex-wrap items-center gap-1"
      data-slot="subagent-destination"
      role="group"
    >
      <SegmentedControl
        className="flex max-w-full flex-wrap [&>button]:max-w-full [&>button]:px-1.5 [&>button]:[overflow-wrap:anywhere]"
        onChange={onChange}
        options={[
          { id: 'card', label: t.statusStack.card },
          { id: 'panel', label: t.statusStack.sidePanel },
          { id: 'both', label: t.statusStack.both }
        ]}
        sizing="content"
        value={destination}
      />
      <Button
        className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
        disabled={openDisabled}
        onClick={onOpenPanel}
        size="micro"
        type="button"
        variant="text"
      >
        {t.statusStack.openPanel}
      </Button>
    </div>
  )
}
