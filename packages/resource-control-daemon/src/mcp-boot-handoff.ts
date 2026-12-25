import { isWorkerGeneration } from '@agnes/protocol'
import type { ResourceAdapterOptions } from './service-adapters.js'

type Store = ResourceAdapterOptions['store']
type Link = Awaited<ReturnType<ResourceAdapterOptions['pool']['acquireSharedWorker']>>
type Handoff = Parameters<Store['recoverWithMcpBootHandoff']>[1]
type Source = NonNullable<Parameters<Store['mcp']['observeWorker']>[3]>

type LaunchFreshMcpWorker = (signal: AbortSignal) => Promise<Link | undefined>

type RegistrationRow = {
  serverId: string
  revision: string
  installation: number
  remainingMs: number | null
}
type Registration = { snapshotRevision: string; rows: readonly RegistrationRow[] }
type ConfirmedRow = RegistrationRow & { sequence: number }

const hash = (value: unknown, length: number) =>
  typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value)
const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function isRegistration(raw: unknown): raw is Registration {
  if (!record(raw) || Object.keys(raw).length !== 2 || !hash(raw.snapshotRevision, 64)) return false
  if (!Array.isArray(raw.rows) || !raw.rows.length) return false
  const servers = new Set()
  const installations = new Set()
  for (const row of raw.rows) {
    if (
      !record(row) ||
      Object.keys(row).length !== 4 ||
      typeof row.serverId !== 'string' ||
      !/^[a-z][a-z0-9._-]{0,127}$/.test(row.serverId) ||
      !hash(row.revision, 64) ||
      !positiveInteger(row.installation) ||
      !(row.remainingMs === null || (positiveInteger(row.remainingMs) && row.remainingMs <= 10_000)) ||
      servers.has(row.serverId) ||
      installations.has(row.installation)
    )
      return false
    servers.add(row.serverId)
    installations.add(row.installation)
  }
  return true
}

function confirmedRows(raw: unknown, registration: Registration): readonly ConfirmedRow[] | undefined {
  if (!record(raw) || Object.keys(raw).length !== 1 || !Array.isArray(raw.rows)) return
  const expected = registration.rows
  if (raw.rows.length !== expected.length) return
  let previousSequence = 0
  const rows: ConfirmedRow[] = []
  for (const [index, issued] of expected.entries()) {
    const row: unknown = raw.rows[index]
    if (
      !record(row) ||
      Object.keys(row).length !== 5 ||
      row.serverId !== issued.serverId ||
      row.revision !== issued.revision ||
      row.installation !== issued.installation ||
      !(
        row.remainingMs === null ||
        (issued.remainingMs !== null &&
          positiveInteger(row.remainingMs) &&
          row.remainingMs <= issued.remainingMs)
      ) ||
      !positiveInteger(row.sequence) ||
      row.sequence <= previousSequence
    )
      return
    previousSequence = row.sequence
    rows.push({ ...issued, remainingMs: row.remainingMs, sequence: row.sequence })
  }
  return rows
}

function protocolError(link: Link, message: string): never {
  link.close(message)
  throw new Error(message)
}

function registrationFor(link: Link, hello: Awaited<Link['hello']>, profileHash: string) {
  if (!Object.hasOwn(hello, 'mcpBootRegistration') && !Object.hasOwn(hello, 'mcpBootConfirm')) return
  const registration = hello.mcpBootRegistration
  if (
    !isRegistration(registration) ||
    !hash(hello.mcpObservation, 32) ||
    hello.mcpObservation !== link.mcpObservation?.invitation ||
    hello.workerKey !== '@shared' ||
    hello.workerKind !== 'session' ||
    !isWorkerGeneration(hello.workerGeneration) ||
    hello.profileHash !== profileHash ||
    hello.resources?.snapshotRevision !== registration.snapshotRevision ||
    !Array.isArray(hello.resources.mcp) ||
    hello.resources.mcp.length ||
    (Object.hasOwn(hello, 'mcpBootConfirm') && hello.mcpBootConfirm !== true)
  )
    protocolError(link, 'invalid shared MCP boot registration')
  return hello.mcpBootConfirm === true ? structuredClone(registration) : undefined
}

export function createMcpBootHandoff({ store, profile, pool }: ResourceAdapterOptions) {
  const lifetime = new AbortController()
  let startup: Promise<void> | undefined
  type Binding = {
    invitation: string
    targets: ReadonlyMap<string, string>
    adopted: boolean
    live(): boolean
  }
  let binding: Binding | undefined
  const pending = new Set<Promise<void>>()
  const stop = () => lifetime.abort()
  const drainReports = async () => {
    while (pending.size) await Promise.allSettled([...pending])
  }
  const confirmOn =
    (launch: LaunchFreshMcpWorker): Handoff['confirm'] =>
    async ({ snapshotRevision, snapshotWasReplacedBy, targets, signal }) => {
      if (!pool.isCurrentSharedWorker) return
      signal.throwIfAborted()
      const link = await launch(signal)
      signal.throwIfAborted()
      if (!link) return
      const hello = await link.hello
      signal.throwIfAborted()
      const current = () => link.alive === true && pool.isCurrentSharedWorker?.(link) === true
      if (!current()) throw new Error('shared worker retired before MCP boot confirmation')
      const registration = registrationFor(link, hello, profile.hash)
      if (!registration || !link.onExit) return
      if (registration.snapshotRevision !== snapshotRevision) {
        if (snapshotWasReplacedBy(registration.snapshotRevision)) return
        protocolError(link, 'MCP boot snapshot contradicts the published recovery snapshot')
      }
      const expected = new Map(targets.map(({ serverId, revision }) => [serverId, revision]))
      if (registration.rows.some(({ serverId, revision }) => expected.get(serverId) !== revision))
        protocolError(link, 'MCP boot registration contradicts durable recovery targets')
      if (registration.rows.length !== targets.length) return

      const witness = link.mcpObservation
      if (!witness || !targets.every(({ serverId }) => witness.bootIsCurrent(serverId)))
        throw new Error('MCP boot targets were superseded before confirmation')
      const { invitation } = witness
      link.onExit(stop)
      const selected: Binding = {
        invitation,
        targets: expected,
        adopted: false,
        live: () =>
          !lifetime.signal.aborted &&
          current() &&
          link.mcpObservation === witness &&
          (selected.adopted || !signal.aborted),
      }
      binding = selected
      const requestSignal = AbortSignal.any([signal, lifetime.signal])
      requestSignal.throwIfAborted()
      const before = new Map(
        registration.rows.map(({ serverId, revision }) => [
          serverId,
          store.mcp.workerObservations.bootSequence(profile.name, serverId, revision, invitation),
        ]),
      )
      const sentAt = performance.now()
      let raw: unknown
      try {
        raw = await link.command(
          'resourceMcpConfirmBoot',
          { mcpObservation: invitation, mcpBootRegistration: registration },
          { timeoutMs: 31_000, signal: requestSignal },
        )
      } catch (error) {
        requestSignal.throwIfAborted()
        // A registration with only settled rows has no outstanding attempt to expire.
        if (
          (error as { code?: unknown } | null)?.code === 'E_MCP_BOOT_CONFIRM_EXPIRED' &&
          registration.rows.some((row) => row.remainingMs !== null) &&
          selected.live() &&
          targets.every(({ serverId }) => witness.bootIsCurrent(serverId))
        )
          return
        throw error
      }
      requestSignal.throwIfAborted()
      const rows = confirmedRows(raw, registration)
      if (!rows || rows.some(({ serverId, sequence }) => sequence <= (before.get(serverId) ?? 0)))
        protocolError(link, 'invalid shared MCP boot confirmation')
      // Use local dispatch time as a conservative bound. The Worker still owns the actual
      // attempt and the first turn's wait. No daemon timer or new connection is started here.
      return {
        invitation,
        rows,
        isCurrent: () => selected.live() && rows.every(({ serverId }) => witness.bootIsCurrent(serverId)),
        isExpired: () =>
          rows.some(({ remainingMs }) => remainingMs !== null && performance.now() >= sentAt + remainingMs),
        adopt: () => {
          selected.adopted = true
        },
      }
    }

  return {
    start(launch: LaunchFreshMcpWorker): Promise<void> {
      startup ??= store
        .recoverWithMcpBootHandoff(profile.name, {
          signal: lifetime.signal,
          confirm: confirmOn(launch),
        })
        .then(() => {
          if (!binding?.adopted) binding = undefined
        })
        .catch(async (error: unknown) => {
          stop()
          await drainReports()
          throw error
        })
      return startup
    },
    stop,
    async drain(): Promise<void> {
      await Promise.allSettled([startup])
      await drainReports()
    },
    report(
      serverId: string,
      source: Source | undefined,
      isCurrent: () => boolean,
      publish: (isCurrent: () => boolean) => Promise<void>,
    ): void {
      const invitation = source?.invitation
      const revision = source?.observation.revision
      const observationId = source?.observation.id
      const tracks = (candidate: Binding) =>
        invitation === candidate.invitation &&
        observationId === candidate.invitation &&
        candidate.targets.get(serverId) === revision
      if (!startup || !source || (binding && !tracks(binding))) {
        void publish(isCurrent).catch(() => undefined)
        return
      }
      const guarded = () => {
        return isCurrent() && (!binding || !tracks(binding) || binding.live())
      }
      if (!guarded()) return
      const task = publish(guarded).catch(() => undefined)
      pending.add(task)
      void task.then(() => pending.delete(task))
    },
  }
}
