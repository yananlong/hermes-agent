import { type Codec, persistentAtom } from '@/lib/persisted'

export type SubagentDestination = 'both' | 'card' | 'panel'

export const SUBAGENT_DESTINATION_STORAGE_KEY = 'hermes.desktop.subagentDestination.v1'

const codec: Codec<SubagentDestination> = {
  decode: raw => (raw === 'both' || raw === 'card' || raw === 'panel' ? raw : 'card'),
  encode: value => (value === 'card' ? null : value)
}

/** Inline cards remain the default. `panel` hides their bodies, `both` keeps the cards and the
 *  side-panel opener, and every mode retains an explicit route to the real side panel. */
export const $subagentDestination = persistentAtom<SubagentDestination>(
  SUBAGENT_DESTINATION_STORAGE_KEY,
  'card',
  codec
)

export function setSubagentDestination(value: SubagentDestination) {
  $subagentDestination.set(value)
}
