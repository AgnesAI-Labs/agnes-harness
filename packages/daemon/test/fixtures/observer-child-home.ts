import { rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { MemorySessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import { requireSessionOwner } from '@agnes/daemon-rpc/local/methods/agnes'
import type { ObserverAdminSnapshot } from '@agnes/protocol/gen/app-server'
import { observerAdminGuard } from '../../src/supervisor/observer-policy-guard.js'
import { home } from './observer-home.js'

export const ownerContext = () => ({
  conn: { credential: { kind: 'local' }, principalId: 'local-owner' },
  signal: new AbortController().signal,
})
export type ChildApp = Awaited<ReturnType<typeof childHome>>

/** An owned HTTP collector that keeps every OTLP JSON body it receives. */
type Resourced = { resource?: { attributes?: { key: string; value: { stringValue?: string } }[] } }
const attributeOf = (value: Resourced, key: string) =>
  value.resource?.attributes?.find((row) => row.key === key)?.value.stringValue
export async function startCollector() {
  const received: { resourceSpans?: unknown[]; resourceLogs?: unknown[]; resourceMetrics?: unknown[] }[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    response.writeHead(200)
    response.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('missing owned collector')
  return {
    received,
    port: address.port,
    /** Every exported span with its resource `session.id`. */
    spans() {
      return received.flatMap((body) =>
        (body.resourceSpans ?? []).flatMap((value) => {
          const resource = value as {
            resource?: { attributes?: { key: string; value: { stringValue?: string } }[] }
            scopeSpans?: { spans?: { name: string; attributes?: unknown[] }[] }[]
          }
          const session = resource.resource?.attributes?.find((row) => row.key === 'session.id')?.value
            .stringValue
          return (resource.scopeSpans ?? []).flatMap((scope) =>
            (scope.spans ?? []).map((span) => ({ session, name: span.name })),
          )
        }),
      )
    },
    /** Every exported log record with its resource `session.id`, event type and ledger seq. */
    logs() {
      return received.flatMap((body) =>
        ((body.resourceLogs ?? []) as (Resourced & { scopeLogs?: { logRecords?: unknown[] }[] })[]).flatMap(
          (value) =>
            (value.scopeLogs ?? []).flatMap((scope) =>
              (
                (scope.logRecords ?? []) as {
                  body?: { stringValue?: string }
                  attributes?: { key: string; value: { doubleValue?: number } }[]
                }[]
              ).map((record) => ({
                session: attributeOf(value, 'session.id'),
                type: record.body?.stringValue,
                seq: record.attributes?.find((row) => row.key === 'agh.ledger.seq')?.value.doubleValue,
              })),
            ),
        ),
      )
    },
    /** Every exported trace, log and metric resource group with its `session.id` and `session.parent_id`. */
    resources() {
      return received.flatMap((body) =>
        (['resourceSpans', 'resourceLogs', 'resourceMetrics'] as const).flatMap((kind) =>
          ((body[kind] ?? []) as Resourced[]).map((value) => ({
            kind,
            session: attributeOf(value, 'session.id'),
            parent: attributeOf(value, 'session.parent_id'),
          })),
        ),
      )
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}

/** Names the failed scenario step; keeps the original error (and its RPC code) as the cause. */
export async function step<T>(name: string, work: Promise<T>) {
  try {
    return await work
  } catch (error) {
    const wrapped = Error(
      `child scenario step ${name} failed: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
      { cause: error },
    )
    Object.assign(wrapped, { code: (error as { code?: unknown })?.code })
    throw wrapped
  }
}
/**
 * A real Worker home with a real ownership index, the production admin guard, enabled channel 1 and a
 * parent 's' (owned by 'local-owner') that spawns `spawns` live resident children with Base
 * `subagent_spawn`. With `grantParent` the owner grants the parent before its spawning turn (4c):
 * `scope-first` installs the turn's scope before the first spawn; `origin-first` holds the turn's
 * scope admission, started before the spawn, until the child exists, with no repair in between.
 * Otherwise the parent is not granted during that turn.
 */
export async function childHome(
  root: string,
  collectorPort: number,
  spawns: number,
  options: {
    grantParent?: 'scope-first' | 'origin-first'
    /** One ordinary parent turn before the spawning turn: the children then inherit a completed turn. */
    parentTurnFirst?: boolean
  } = {},
) {
  const ownership = new MemorySessionPrincipalOwnership()
  if (!ownership.bindNew('s', 'local-owner') || !ownership.activateNew('s', 'local-owner'))
    throw Error('missing parent owner')
  const app = await home(root, true, { otlp: true, children: true, ownership })
  const cx = {
    sessionOwnership: ownership,
    registry: { get: () => undefined },
    workspaces: { sessionPath: () => undefined },
  }
  const policyPort = app.runtime.policy as typeof app.runtime.policy & {
    childGuard?: (id: string, caller: unknown, scope: unknown) => Promise<boolean>
  }
  const guard = observerAdminGuard({
    local: () => {},
    owner: (id, caller) => requireSessionOwner(cx)('observer', id, caller),
    ...(policyPort.childGuard ? { child: policyPort.childGuard } : {}),
    readOnly: async () => false,
  } as Parameters<typeof observerAdminGuard>[0])
  const ports = app.runtime.policy.admin(guard)
  const initial = await step('get', ports.observer.get({}, ownerContext()))
  if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
  await step(
    'enrollPolicy',
    ports.observer.enrollPolicy(
      { mode: 'newNamespace', precondition: initial.precondition, abandonPreviousObserverPermissions: true },
      ownerContext(),
    ),
  )
  await step(
    'observability',
    ports.observability(
      { settings: { enabled: true, endpoint: `http://127.0.0.1:${collectorPort}`, batchSize: 1 } },
      ownerContext(),
    ),
  )
  // Channel 1 is on before the parent exists, so the parent is admitted.
  await step('open', app.open())
  if (options.parentTurnFirst) await step('parent turn', app.prompt([]))
  const ready = async (id?: string): Promise<Extract<ObserverAdminSnapshot, { state: 'ready' }>> => {
    const value = await step(
      `get ${id ?? ''}`,
      ports.observer.get(id ? { sessionId: id } : {}, ownerContext()),
    )
    if (value.state !== 'ready') throw Error(`policy not ready: ${JSON.stringify(value)}`)
    return value
  }
  const cas = async () => {
    const value = await ready()
    return { expectedPolicyNamespaceId: value.policyNamespaceId, expectedPolicyRevision: value.revision }
  }
  const destinationId = async () => (await ready()).channels.otlp.destinationId!
  /** Channels other than `otlp` are not grantable; a case passes one to prove it is refused. */
  const activate = async (id: string, channel = 'otlp') =>
    step(
      `activate ${id} ${channel}`,
      ports.observer.activate(
        { ...(await cas()), sessionId: id, channel: channel as 'otlp', destinationId: await destinationId() },
        ownerContext(),
      ),
    )
  const spawning = (hold: boolean) =>
    app.prompt([
      { tool: 'tool_describe', args: { name: 'subagent_spawn' } },
      ...Array.from({ length: spawns }, (_, n) => ({
        tool: 'subagent_spawn',
        args: { task: `child task ${n}`, isolation: 'shared', wait: true },
        ...(hold && !n ? { hold: true } : {}),
      })),
    ])
  /** Every reply to the parent's held turn-scope admissions (`origin-first` only), in order. */
  const scopeAdmissions: unknown[] = []
  if (options.grantParent === 'scope-first') {
    // The parent's spawning turn is granted and its scope is installed before the first spawn.
    await activate('s')
    await step('reconcile', app.runtime.reconcile())
    await writeFile(join(root, 'hold-parent-step'), 'synthetic')
    const turn = spawning(true)
    for (const deadline = Date.now() + 20_000; !app.runtime.otlpHealth().scopes; await pause(25)) {
      if (Date.now() > deadline) throw Error('the spawning turn scope was not installed')
      await step('reconcile', app.runtime.reconcile())
    }
    await rm(join(root, 'hold-parent-step'))
    await step('spawn', turn)
  } else if (options.grantParent === 'origin-first') {
    await activate('s')
    await step('reconcile', app.runtime.reconcile())
    await writeFile(join(root, 'hold-parent-step'), 'synthetic')
    const turn = spawning(true)
    // On the captured Worker link, answer the parent's turn-scope admission only once the child (and so
    // its origin) exists. The serialized tick that sent it ran discovery before the spawn, so no repair
    // can witness that origin first.
    const worker = app.pool.businessWorker()
    if (!worker) throw Error('missing captured Worker')
    const link = worker.link as {
      command(method: string, params: unknown, options?: unknown): Promise<unknown>
    }
    const command = link.command
    let admitting!: () => void
    const admitted = new Promise<void>((resolve) => {
      admitting = resolve
    })
    link.command = async (method, params, opts) => {
      const value = params as { id?: unknown; operation?: unknown; input?: { turnStartSeq?: unknown } }
      if (
        method !== 'observer.backend' ||
        value?.id !== 's' ||
        value.operation !== 'otlp.root' ||
        value.input?.turnStartSeq === undefined
      )
        return command.call(link, method, params, opts)
      admitting()
      while (!(await app.childKeys()).length) await pause(10)
      const result = await command.call(link, method, params, opts)
      scopeAdmissions.push(result)
      return result
    }
    try {
      let tick: Promise<unknown> = Promise.resolve()
      for (let entered = false, deadline = Date.now() + 20_000; !entered; ) {
        if (Date.now() > deadline) throw Error('the spawning turn scope admission did not start')
        tick = app.runtime.reconcile()
        entered = await Promise.race([admitted.then(() => true), tick.then(() => false)])
        if (!entered) await pause(25)
      }
      await rm(join(root, 'hold-parent-step'))
      await step('spawn', turn)
      await step('held reconcile', tick)
    } finally {
      link.command = command
    }
  } else await step('spawn', spawning(false))
  const keys = await app.childKeys()
  if (keys.length !== spawns) throw Error(`expected ${spawns} children, got ${JSON.stringify(keys)}`)
  // The parent's spawns recorded origins: wait until the real repair witnessed them (root admission).
  const rootSupported = async () => {
    const link = app.pool.businessWorker()!.link
    const result = (await link.command('observer.backend', {
      id: 's',
      operation: 'otlp.root',
      input: {},
      runId: `probe-${Math.random()}`,
    })) as { supported?: boolean }
    return result?.supported === true
  }
  for (const deadline = Date.now() + 20_000; !(await step('root', rootSupported())); await pause(50)) {
    if (Date.now() > deadline) throw Error('parent origins were not repaired')
    await step('reconcile', app.runtime.reconcile())
  }
  return {
    app,
    ownership,
    ports,
    keys,
    scopeAdmissions,
    ready,
    async enroll(id: string) {
      return step(
        `enroll ${id}`,
        ports.observer.enrollContinuation(
          { ...(await cas()), sessionId: id, reason: 'fork' },
          ownerContext(),
        ),
      )
    },
    activate,
    async revoke(id: string) {
      return step(
        `revoke ${id}`,
        ports.observer.revoke(
          { ...(await cas()), sessionId: id, channel: 'otlp', destinationId: await destinationId() },
          ownerContext(),
        ),
      )
    },
    /** The parent's real turn: one `subagent_send_message` to each listed child. */
    async message(targets: readonly string[]) {
      await app.prompt([
        { tool: 'tool_describe', args: { name: 'subagent_send_message' } },
        ...targets.map((childKey) => ({
          tool: 'subagent_send_message',
          args: { childKey, text: 'continue' },
        })),
      ])
    },
    /** The child's ledger rows (its reads include the parent prefix up to its boundary). */
    async rows(id: string) {
      const rows: { seq: number; type: string }[] = []
      const head = (await app.pool.businessWorker()!.link.command('observer.backend', {
        id,
        operation: 'head',
        input: {},
        runId: `probe-${Math.random()}`,
      })) as { seq: number }
      for (let fromSeq = 1; fromSeq <= head.seq; ) {
        const page = await app.runtime.source.scan(
          id,
          { fromSeq, toSeq: head.seq, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 1024 * 1024 },
          new AbortController().signal,
        )
        rows.push(...page.events)
        if (!page.events.length || page.nextSeq <= fromSeq) return rows
        fromSeq = page.nextSeq
      }
      return rows
    },
    /** Waits until the child has ended `count` turns (children spawned in the parent's first turn
     * inherit no ended turn). */
    async turnsEnded(id: string, count: number) {
      for (const deadline = Date.now() + 20_000; Date.now() < deadline; await pause(25)) {
        const rows = await this.rows(id)
        if (rows.filter((row) => row.type === 'turn/end').length >= count) return
      }
      throw Error(`child ${id} did not end ${count} turns`)
    },
  }
}
