import { Icon } from './icon.js'
import type { IconName } from './icon-set.js'

export type IconTileTone = 'azure' | 'indigo' | 'emerald' | 'amber' | 'violet' | 'slate'

/** The small tinted squircle that leads a settings row, a list row or a card header. */
export function IconTile({ name, tone }: { name: IconName; tone?: IconTileTone | undefined }) {
  return (
    <span className="agh-icon-tile" data-tile-tone={tone} aria-hidden="true">
      <Icon name={name} />
    </span>
  )
}
