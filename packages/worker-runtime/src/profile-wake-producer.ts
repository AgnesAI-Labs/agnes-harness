import type { HostOptions } from '@agnes/host'
import type { BoundWakeReceipt } from '@agnes/protocol'
import type { SharedSessionChannel } from './shared-session-channel.js'

/** Owner is injected by the verified row bridge, and rechecked by the daemon's queue owner. */
export function profileWakeProducer(channel: SharedSessionChannel): NonNullable<HostOptions['boundWakes']> {
  type Port = ReturnType<NonNullable<HostOptions['boundWakes']>>
  return (owner, integrity) => {
    const port: Port = {
      supportsNavigationCard: true,
      supportsCustomNavigationCard: true,
      enqueue: async (input) => {
        const payload =
          Object.hasOwn(input, 'navigationCard') && input.navigationCard === undefined
            ? (({ navigationCard: _omitted, ...rest }) => rest)(input)
            : input
        return channel.run('@profile', () =>
          channel.request(
            'bound-wake',
            { owner, integrity, action: 'enqueue', input: payload },
            AbortSignal.timeout(31000),
          ),
        ) as Promise<BoundWakeReceipt>
      },
      read: async (wakeId) =>
        channel.run('@profile', () =>
          channel.request(
            'bound-wake',
            { owner, integrity, action: 'read', wakeId },
            AbortSignal.timeout(31000),
          ),
        ) as Promise<BoundWakeReceipt>,
    }
    return Object.freeze(port)
  }
}
