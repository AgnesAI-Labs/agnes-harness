import { ChannelIcon } from '@agnes/web-ui'
import type { SessionBindingBadge } from './draft-channel-state.js'

export function ChannelSessionIcon({ binding }: { binding: SessionBindingBadge }) {
  return (
    <span
      className="session-channel-mark"
      data-testid="session-channel-badge"
      role="img"
      title={binding.providerName}
      aria-label={binding.providerName}
    >
      <ChannelIcon icon={binding.icon} />
    </span>
  )
}
