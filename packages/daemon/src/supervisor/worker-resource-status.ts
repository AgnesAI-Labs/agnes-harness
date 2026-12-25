import { randomBytes } from 'node:crypto'
import type { McpStatus, WorkerGeneration } from '@agnes/protocol'
import { type ResourceWorkerReport, resourceWorkerObservation } from '@agnes/resource-control-daemon'
import {
  isMcpObservation,
  MCP_OBSERVATION_ARG,
  type McpObservation,
  type ResourceStatusFrame,
  type WorkerHello,
} from './frames.js'
import type { WorkerLink } from './worker-link.js'

export type WorkerResourceStatusObserver = (input: {
  sessionKey: string
  serverId: string
  status: McpStatus
  isCurrent: () => boolean
  legacyBootIsCurrent?: (serverId: string) => boolean
  source?: {
    invitation: string
    bootIsCurrent: (serverId: string) => boolean
    observation: McpObservation
  }
}) => void

type McpWorkerInvitation = Readonly<{
  invitation: string
  bootIsCurrent: (serverId: string) => boolean
}>

export type McpWorkerSlot = { mcpInvitation?: McpWorkerInvitation }

type SharedSlot = McpWorkerSlot & {
  token: string
  generation: WorkerGeneration
  resourceControl: boolean
  link?: WorkerLink | undefined
  starting?: Promise<WorkerLink> | undefined
}

export type WorkerBootstrapObserver = (input: {
  sessionKey: string
  workerKind: 'session' | 'service'
  report: ResourceWorkerReport
}) => Promise<void> | void

export function inviteMcpWorker(
  shared: boolean,
  options: {
    onResourceStatus?: WorkerResourceStatusObserver
    mcpObservationBoot?: () => (serverId: string) => boolean
  },
): McpWorkerSlot {
  if (!shared || !options.onResourceStatus) return {}
  return {
    mcpInvitation: {
      invitation: randomBytes(16).toString('hex'),
      bootIsCurrent: options.mcpObservationBoot?.() ?? (() => false),
    },
  }
}

export function mcpWorkerArgs(entry: string, slot: McpWorkerSlot): string[] {
  return slot.mcpInvitation ? [entry, MCP_OBSERVATION_ARG + slot.mcpInvitation.invitation] : [entry]
}

/** A negotiated Worker can publish MCP observations only on the live status path. */
export async function observeWorkerBootstrap(
  hello: WorkerHello,
  link: WorkerLink,
  observe: WorkerBootstrapObserver | undefined,
): Promise<boolean> {
  if (!hello.resources) return true
  const observation = resourceWorkerObservation(hello)
  if (!observation) {
    link.close('invalid resource bootstrap report')
    return false
  }
  try {
    await observe?.({
      sessionKey: hello.workerKey,
      workerKind: observation.workerKind,
      report: hello.mcpObservation ? { ...observation.report, mcp: [] } : observation.report,
    })
    return true
  } catch {
    link.close('resource bootstrap observation rejected')
    return false
  }
}

export function admitMcpWorker(slot: McpWorkerSlot, hello: WorkerHello, link: WorkerLink): WorkerLink {
  link.mcpObservation = hello.mcpObservation ? slot.mcpInvitation : undefined
  return link.admit(hello)
}

/** Binds live status broadcasts to this socket's pending claim and eventual shared link. */
export function workerResourceStatus(
  slots: ReadonlyMap<string, SharedSlot>,
  isStopping: () => boolean,
  observe?: WorkerResourceStatusObserver,
) {
  const sharedSlot = () => (isStopping() ? undefined : slots.get('@shared'))
  let source:
    | {
        ready: Promise<WorkerLink>
        isCurrent: () => boolean
        invitation: McpWorkerInvitation | undefined
        legacyBootIsCurrent: ((serverId: string) => boolean) | undefined
      }
    | undefined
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
        return hello.mcpObservation === undefined
      if (hello.mcpObservation !== undefined && hello.mcpObservation !== slot.mcpInvitation?.invitation)
        return false
      source = {
        ready: slot.starting,
        invitation: hello.mcpObservation ? slot.mcpInvitation : undefined,
        legacyBootIsCurrent: hello.mcpObservation ? undefined : slot.mcpInvitation?.bootIsCurrent,
        isCurrent: () =>
          link.alive &&
          sharedSlot() === slot &&
          slot.link === link &&
          slot.generation === hello.workerGeneration,
      }
      return true
    },
    receive(frame: ResourceStatusFrame) {
      if (!source || !observe) return
      const { ready, isCurrent, invitation, legacyBootIsCurrent } = source
      const { serverId, status, observation } = frame
      // An absent, malformed or unsolicited private frame never takes the legacy path.
      if (invitation ? !isMcpObservation(observation) : Object.hasOwn(frame, 'observation')) return
      // Boot broadcasts follow hello immediately. Deliver from the same promise in frame order
      // without blocking the link's frame queue, which admission may still need for replies.
      void ready.then(
        (link) => {
          if (!isCurrent()) return
          try {
            observe({
              sessionKey: '@shared',
              serverId,
              status,
              isCurrent,
              ...(invitation && observation ? { source: { ...invitation, observation } } : {}),
              ...(legacyBootIsCurrent ? { legacyBootIsCurrent } : {}),
            })
          } catch {
            link.close('worker frame projection failed')
          }
        },
        () => undefined,
      )
    },
  }
}
