import type { McpStatus, WorkerGeneration } from '@agnes/protocol'
import type { WorkerLink } from './worker-link.js'

export type WorkerResourceStatusObserver = (input: {
  sessionKey: string
  serverId: string
  status: McpStatus
  isCurrent: () => boolean
}) => void

type SharedSlot = {
  token: string
  generation: WorkerGeneration
  resourceControl: boolean
  link?: WorkerLink | undefined
  starting?: Promise<WorkerLink> | undefined
}

/** Binds live status broadcasts to this socket's pending claim and eventual shared link. */
export function workerResourceStatus(
  slots: ReadonlyMap<string, SharedSlot>,
  isStopping: () => boolean,
  observe?: WorkerResourceStatusObserver,
) {
  const sharedSlot = () => (isStopping() ? undefined : slots.get('@shared'))
  let source: { ready: Promise<WorkerLink>; isCurrent: () => boolean } | undefined
  return {
    identify(hello: Awaited<WorkerLink['hello']>, link: WorkerLink) {
      const slot = sharedSlot()
      if (
        !observe ||
        hello.workerKey !== '@shared' ||
        hello.workerKind !== 'session' ||
        !slot?.starting ||
        slot.resourceControl ||
        slot.token !== hello.token ||
        slot.generation !== hello.workerGeneration
      )
        return
      source = {
        ready: slot.starting,
        isCurrent: () =>
          link.alive &&
          sharedSlot() === slot &&
          slot.link === link &&
          slot.generation === hello.workerGeneration,
      }
    },
    receive(serverId: string, status: McpStatus) {
      if (!source || !observe) return
      const { ready, isCurrent } = source
      // Boot broadcasts follow hello immediately. Deliver from the same promise in frame order
      // without blocking the link's frame queue, which admission may still need for replies.
      void ready.then(
        (link) => {
          if (!isCurrent()) return
          try {
            observe({ sessionKey: '@shared', serverId, status, isCurrent })
          } catch {
            link.close('worker frame projection failed')
          }
        },
        () => undefined,
      )
    },
  }
}
