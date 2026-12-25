import type { ConnectionStatusEvent } from '@agnes/base'
import type { McpStatus } from '@agnes/protocol'
import type { McpBootRegistrationRow } from './mcp-boot-registration.js'
import type { McpInitialCatalogs } from './mcp-initial-catalogs.js'
import type { McpServerSnapshotEntry } from './mcp-server-rows.js'

/** A new object for each actual Host installation, even if Host reuses its row specification. */
export type McpRowMount = Readonly<{
  serverId: string
  revision: string
  bindingKind: McpServerSnapshotEntry['definition']['secretBinding']['kind'] | undefined
  displayName: string
  signal: AbortSignal
}>

export type ObserveMcpRowMount = (mount: McpRowMount) => Readonly<{
  onFirstAttempt(ready: Promise<unknown>, reportAttempt?: (ready: Promise<unknown>) => void): void
  onStatus(event: ConnectionStatusEvent): void
}>

type ObserveDefinition = (entry: McpServerSnapshotEntry) => Readonly<{
  epoch?: number
  mount: ObserveMcpRowMount
}>

// Scope the private mount observer to this derivation's options, preserving the exported row API.
export const mcpRowObservers = new WeakMap<object, ObserveDefinition>()

type McpRowObservation = Readonly<{
  status: McpStatus
  tools?: Extract<ConnectionStatusEvent, { state: 'ready' }>['tools']
}>

type Attempt = {
  ready: Promise<unknown>
  deadline: number
  cancel(): void
  tracked?: boolean
  settledAt?: number
  cancelled?: boolean
}
type Installation = {
  readonly id: number
  readonly mount: McpRowMount
  readonly plan: RowPlan
  readonly observationId: string | undefined
  replaced?: boolean
  first?: McpRowObservation
  latest?: McpRowObservation
  published?: McpRowObservation
  attempt?: Attempt
}
type RowPlan = {
  readonly revision: string
  readonly epoch: number | undefined
  readonly observationId: string | undefined
  confirmed: boolean
  installations: Set<Installation>
}
type Publication = {
  plans: Map<string, RowPlan>
  started: Set<Installation>
}

function retiredAttempt() {
  return { error: new DOMException('MCP row installation retired', 'AbortError') }
}

/** Host claims distinguish actual installations. Plans only tell which factories can supply them. */
export function createMcpRowInstallations(
  initialCatalogs: McpInitialCatalogs,
  cap: number,
  observe: (mount: McpRowMount, event: ConnectionStatusEvent) => McpRowObservation,
  report: (installation: Installation, observation: McpRowObservation, isCurrent: () => boolean) => void,
  notify: () => void,
) {
  let requested = new Map<string, RowPlan>()
  const admitted = new Map<string, RowPlan>()
  const selected = new Map<string, Installation>()
  let publishing: Publication | undefined
  let nextInstallationId = 0

  const cancel = (plan: RowPlan | undefined) => {
    for (const installation of plan?.installations ?? []) installation.attempt?.cancel()
  }
  const isSelected = (installation: Installation) =>
    !installation.mount.signal.aborted && selected.get(installation.mount.serverId) === installation
  const publish = (installation: Installation, observation: McpRowObservation) => {
    installation.published = observation
    report(installation, observation, () => isSelected(installation))
  }
  const newest = (plan: RowPlan | undefined) => plan && [...plan.installations].at(-1)
  const sync = (serverId: string, justConfirmed = false) => {
    const plan = admitted.get(serverId)
    const next = newest(plan)
    const previous = selected.get(serverId)
    if (previous && (previous !== next || !next?.latest)) previous.replaced = true
    if (next?.latest) {
      selected.set(serverId, next)
      const first = next.first
      delete next.first
      if (first && first !== next.latest) publish(next, first)
      if (justConfirmed || previous !== next || next.published !== next.latest) publish(next, next.latest)
    } else if (previous) {
      selected.delete(serverId)
      notify()
    }
    for (const installation of plan?.installations ?? []) {
      const attempt = installation.attempt
      if (attempt && !attempt.tracked) {
        attempt.tracked = true
        initialCatalogs.trackUntil(attempt.ready, attempt.deadline, serverId)
      }
    }
  }

  function mountObserver(plan: RowPlan): ObserveMcpRowMount {
    return (mount) => {
      const { serverId, signal } = mount
      const installation: Installation = {
        id: ++nextInstallationId,
        mount,
        plan,
        observationId: plan.observationId,
      }
      const pending = () => publishing?.plans.get(serverId) === plan
      const eligible = () => !signal.aborted && (pending() || admitted.get(serverId) === plan)
      if (eligible()) {
        plan.installations.add(installation)
        signal.addEventListener(
          'abort',
          () => {
            plan.installations.delete(installation)
            installation.attempt?.cancel()
            if (selected.get(serverId) !== installation) return
            // Existing waiters stop at retirement, including while Host is rolling back.
            if (publishing) notify()
            else sync(serverId)
          },
          { once: true },
        )
      }
      return {
        onStatus(event) {
          if (!eligible() || !plan.installations.has(installation)) return
          const observation = observe(mount, event)
          installation.latest = observation
          if (!installation.published) installation.first ??= observation
          if (!publishing) sync(serverId)
          else if (selected.get(serverId) === installation) {
            // A surviving incumbent still reports until another actual installation replaces it.
            const replacement = newest(publishing.plans.get(serverId))
            if (!replacement || replacement === installation) publish(installation, observation)
          }
        },
        onFirstAttempt(ready, reportAttempt) {
          if (!eligible() || !plan.installations.has(installation)) {
            // A stale live-generation restore must not add a new recovery wait after revocation.
            reportAttempt?.(Promise.resolve(retiredAttempt()))
            return
          }
          let cancel!: () => void
          const retired = new Promise<{ error: DOMException }>((resolve) => {
            cancel = () => resolve(retiredAttempt())
          })
          if (installation.attempt) installation.replaced = true
          const attempt: Attempt = {
            ready: Promise.race([ready, retired]),
            deadline: performance.now() + cap,
            cancel() {
              attempt.cancelled = true
              cancel()
            },
          }
          installation.attempt = attempt
          const settle = () => {
            attempt.settledAt = performance.now()
          }
          void attempt.ready.then(settle, settle)
          // Host's live restorer can also track this attempt for recovery. The shared tracker
          // keys by promise, so both registrations use the same retirement and catalog outcome.
          reportAttempt?.(installation.attempt.ready)
          if (pending()) publishing?.started.add(installation)
          if (!publishing && selected.get(serverId) === installation) sync(serverId)
        },
      }
    }
  }

  return {
    begin() {
      const publication: Publication = { plans: new Map(), started: new Set() }
      publishing = publication
      let succeeded = false
      return {
        row(serverId: string, revision: string, epoch: number | undefined, observationId?: string) {
          const plan = [requested.get(serverId), admitted.get(serverId)].find(
            (item) => item?.revision === revision && item.epoch === epoch,
          ) ?? { revision, epoch, observationId, confirmed: false, installations: new Set<Installation>() }
          publication.plans.set(serverId, plan)
          return { ...(epoch === undefined ? {} : { epoch }), mount: mountObserver(plan) }
        },
        finish(ok: boolean): Promise<unknown>[] {
          const servers = new Set([...admitted.keys(), ...publication.plans.keys()])
          requested = publication.plans
          publishing = undefined
          for (const serverId of servers) {
            const previous = admitted.get(serverId)
            const candidate = requested.get(serverId)
            // A rejected publication can leave individual Host containers on the new row.
            // On refusal, keep only a plan with a surviving Host installation.
            const next = ok ? candidate : [candidate, previous].find((plan) => plan?.installations.size)
            const justConfirmed = !!next && ok && !next.confirmed
            if (justConfirmed) next.confirmed = true
            if (previous !== next) cancel(previous)
            if (next) admitted.set(serverId, next)
            else admitted.delete(serverId)
            sync(serverId, justConfirmed && next.observationId !== undefined)
          }
          succeeded = ok
          return [...publication.started].flatMap(({ mount, plan, attempt }) =>
            admitted.get(mount.serverId) === plan && !mount.signal.aborted && attempt ? [attempt.ready] : [],
          )
        },
        bootTarget(serverId: string, revision: string, invitation: string) {
          const isPublicationCurrent = () => succeeded && !publishing && requested === publication.plans
          if (!isPublicationCurrent()) return undefined
          const installation = selected.get(serverId)
          const attempt = installation?.attempt
          const observation = installation?.published
          if (
            !installation ||
            !observation ||
            installation.replaced ||
            installation.mount.signal.aborted ||
            installation.mount.revision !== revision ||
            installation.observationId !== invitation ||
            newest(admitted.get(serverId)) !== installation ||
            !publication.started.has(installation) ||
            !attempt?.tracked ||
            attempt.cancelled
          )
            return undefined
          const remainingMs =
            attempt.settledAt !== undefined && attempt.settledAt < attempt.deadline
              ? null
              : Math.ceil(attempt.deadline - performance.now())
          // Keep the identity even after expiry so confirmation can distinguish it from
          // a remount. The caller never registers or reports an expired row.
          const row: McpBootRegistrationRow = {
            serverId,
            revision,
            installation: installation.id,
            remainingMs,
          }
          return {
            row,
            status: observation.status,
            isCurrent: () =>
              isPublicationCurrent() &&
              isSelected(installation) &&
              !installation.replaced &&
              installation.attempt === attempt &&
              !attempt.cancelled &&
              installation.published === observation,
          }
        },
      }
    },
    current(serverId: string) {
      const installation = selected.get(serverId)
      return installation?.mount.signal.aborted === false ? installation : undefined
    },
    connecting() {
      return [...selected.values()].flatMap(({ mount, published }) =>
        !mount.signal.aborted && published?.status.connectionState === 'connecting'
          ? [{ serverId: mount.serverId, displayName: mount.displayName }]
          : [],
      )
    },
    revoke(serverId: string) {
      cancel(admitted.get(serverId))
      cancel(publishing?.plans.get(serverId))
      admitted.delete(serverId)
      requested.delete(serverId)
      publishing?.plans.delete(serverId)
      selected.delete(serverId)
    },
  }
}
