import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createObservability, observabilityDestinationKey } from '@agnes/observability'
import type {
  ObservabilityExportScope,
  ObserverReadPort,
  ObserverRecoveryAnchor,
} from '@agnes/observability/contract'
import { filterObserverEvent } from '@agnes/observability/observer'
import { memoryCollector, writeObserverPolicy } from '@agnes/observability/testkit'
import {
  type EventEnvelope,
  type InferenceEvent,
  jcs,
  type ObserverGrant,
  type ObserverProjectionRules,
  sha256Hex,
} from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { ObserverLocalBackendCommand } from '../src/runtime/services/observer-assembly.js'
import { createObserverOriginState } from '../src/runtime/services/observer-origin-state.js'
import { readObserverRoot } from '../src/runtime/services/observer-root-admission.js'
import { createTestHost } from '../testkit/index.js'
import { privateTempRoot } from './fixtures/private-temp.js'

// The Host keeps its source-current owner private; record the actual instance it creates, unchanged.
const created = vi.hoisted(() => ({ sources: [] as unknown[] }))
vi.mock('../src/runtime/services/observer-source-current.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/runtime/services/observer-source-current.js')>()
  return {
    ...actual,
    createObserverSourceCurrent: (...args: Parameters<typeof actual.createObserverSourceCurrent>) => {
      const value = actual.createObserverSourceCurrent(...args)
      created.sources.push(value)
      return value
    },
  }
})
const { createObserverSourceCurrent } = await import('../src/runtime/services/observer-source-current.js')
type SourceCurrent = ReturnType<typeof createObserverSourceCurrent>
type Binding = NonNullable<ReturnType<SourceCurrent['bind']>>
type Root = {
  supported: boolean
  throughSeq?: number
  integrityDigest?: string
  sourceBinding?: string
  grantActorDigest?: string
}
type Step = { tool?: string; text?: string }

const signal = new AbortController().signal
const owner = { credential: 'synthetic', signal }
const local = { credential: 'local', signal }
const actor = { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} }
const rules: ObserverProjectionRules = {
  rulesVersion: 'v1',
  schemaVersion: 1,
  canonicalizationVersion: 'jcs-utf8-lf-v1',
  accountingVersion: 'v1',
  classificationVersion: 'v1',
  timingVersion: 'v1',
  redactionVersion: 'v1',
  toolCategories: [],
}
const cleanups: (() => Promise<void>)[] = []
const gates: (() => void)[] = []
afterEach(async () => {
  // A failed case may leave a spawning tool waiting; release it before the Host closes.
  for (const open of gates.splice(0)) open()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A point the spawning tool waits at; `entered` resolves once the tool reaches it. */
function gate() {
  let open!: () => void, reached!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  const entered = new Promise<void>((resolve) => {
    reached = resolve
  })
  gates.push(() => open())
  return {
    open,
    entered,
    wait: async () => {
      reached()
      await opened
    },
  }
}
/** The real exporter's transport health: its queued and dropped rows. */
function exporterHealth(exporter: ReturnType<typeof createObservability>) {
  const value = exporter.health?.()
  if (!value) throw Error('missing exporter health')
  return value
}
const reply = (step: Step): InferenceEvent[] =>
  step.tool
    ? [
        {
          type: 'toolcall_end',
          call: { toolUseId: '', name: step.tool, args: {}, ordinal: 0 },
          via: 'native',
        },
        { type: 'done', reason: 'toolUse' },
      ]
    : [
        { type: 'text_delta', delta: step.text ?? 'idle' },
        { type: 'done', reason: 'stop' },
      ]

/**
 * A real Host with the real default loop, Core child-origin issuer, origin repair and Observer writer.
 * The parent 's' holds an OTLP grant; its model calls `spawn_child`, which creates a real child.
 */
async function grantedParent() {
  const { fakeModel, ScriptedProvider } = await import('@agnes/ai/testkit')
  const { Type } = await import('@sinclair/typebox')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-spawn-binding-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const privateRoot = join(root, 'outside-fixture-witness')
  const models = [fakeModel({ route: 'gw', id: 'm1' })]
  const steps: Step[] = []
  const parentModel = new ScriptedProvider({
    models,
    scripts: [() => reply(steps.shift() ?? { text: 'idle' })],
    onExhausted: 'repeat-last',
  })
  const childModel = new ScriptedProvider({ models, scripts: [() => reply({ text: 'child turn' })] })
  let anchor: ObserverRecoveryAnchor | undefined,
    witnessed: import('@agnes/observability/contract').ObserverRecoveryWitness | undefined,
    backend: ObserverLocalBackendCommand = () => Promise.reject(Error('missing actual Observer backend'))
  const sources = created.sources.length
  const { host } = await createTestHost({
    dataDir: root,
    disableSessionTitle: true,
    treeBudgetCredits: 20,
    provider: {
      models: () => models,
      infer: (request, options) =>
        (request.sessionKey === 's' ? parentModel : childModel).infer(request, options),
    },
    presets: { standard: { name: 'standard', extends: 'base', tools: { core: ['spawn_child'] } } },
    observer: {
      privateRoot,
      rules: () => rules,
      authorize: async () => ({
        actor,
        policy: {
          revision: 1,
          telemetryDisabled: false,
          destinations: [{ channel: 'otlp', destinationId: 'synthetic' }],
        },
      }),
      continuity: {
        inspect: async () =>
          anchor
            ? { state: 'continuous', continuityId: anchor.continuityId }
            : { state: 'continuationRequired' },
        enroll: async () => undefined,
        witness: async (id, input) => {
          const head = (await backend(id, 'head', {}, signal)) as { streamId: string }
          if (anchor?.version !== 2) throw Error('missing outside fixture binding')
          anchor = { ...anchor, ...input, streamId: head.streamId, version: 2, originSeal: null }
        },
        executeRecovery: (_id, operation, input) => {
          const result = Promise.resolve().then(() => {
            if (operation === 'anchor') return anchor
            witnessed = input as typeof witnessed
            return undefined
          })
          return {
            result,
            drained: result.then(() => {
              if (operation === 'witness' && anchor && witnessed)
                anchor = {
                  ...anchor,
                  seq: witnessed.seq,
                  integrityDigest: witnessed.integrityDigest,
                  policyRevision: witnessed.policyRevision,
                  ...(anchor.version === 2 && witnessed.version === 2
                    ? { originSeal: witnessed.originSeal }
                    : {}),
                }
            }),
          }
        },
      },
      integrityAt: (id, seq, abort) => backend(id, 'integrityAt', { seq }, abort) as Promise<string>,
      fenceRequests: () => undefined,
    },
  })
  cleanups.push(() => host.close())
  const command = host.observerCommand
  if (!command || !host.observerBackend) throw Error('missing actual Observer ports')
  backend = host.observerBackend
  const sourceCurrent = created.sources[sources] as SourceCurrent
  if (!sourceCurrent || created.sources.length !== sources + 1) throw Error('missing Host source-current')
  const hooks: { before?: (() => Promise<void>) | undefined; after?: (() => Promise<void>) | undefined } = {}
  const children: string[] = []
  host.kernel.tools.add(
    {
      name: 'spawn_child',
      description: 'spawn a child',
      parameters: Type.Object({}),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: true,
        replay: 'never',
        requiresApproval: 'never',
      },
      execute: async (_args: unknown, context: import('@agnes/extension-api').ToolContext) => {
        const before = hooks.before
        hooks.before = undefined
        await before?.()
        const { childKey } = await context.subagent.spawn('child task', { isolation: 'shared', start: false })
        children.push(childKey)
        const after = hooks.after
        hooks.after = undefined
        await after?.()
        return { content: [{ type: 'text', text: 'spawned' }] }
      },
    } as never,
    { source: 'fixture', trust: 'builtin' },
  )
  // Off by default: the owner enables a channel before the session exists, so it is admitted.
  writeObserverPolicy({
    home: root,
    profile: 'local-dev',
    persistence: join(root, 'sessions.db'),
    privateRoot,
    enabled: { usage: true },
  })
  const parent = await host.createSession({ key: 's', cwd: root })
  const head = (await backend('s', 'head', {}, signal)) as {
    streamId: string
    seq: number
    policyRevision: number
  }
  anchor = {
    version: 2,
    bindingDigest: 'b'.repeat(64),
    originSeal: null,
    continuityId: '00000000-0000-4000-8000-000000000001',
    streamId: head.streamId,
    seq: head.seq,
    integrityDigest: (await backend('s', 'integrityAt', { seq: head.seq }, signal)) as string,
    policyRevision: head.policyRevision,
    preparedDigest: sha256Hex(jcs([])),
    anchorDigest: 'a'.repeat(64),
  }
  // The owner's order for a new root: local reconciliation (first witness), rules, then the grant.
  await command('s', 'reconcileLocal', {}, local)
  await command('s', 'installRules', { rulesVersion: 'v1' }, owner)
  const grant = (await command(
    's',
    'activate',
    { channel: 'otlp', destinationId: 'synthetic', expectedPolicyRevision: 1 },
    owner,
  )) as ObserverGrant
  // A real exporter whose capture scope is the published binding, as the Worker context makes it.
  const exportHome = privateTempRoot('observer-spawn-export-')
  cleanups.push(() => rm(exportHome, { recursive: true, force: true }))
  const collector = await memoryCollector()
  cleanups.push(() => collector.close())
  const config = { enabled: true, endpoint: collector.endpoint, batchMs: 30_000 }
  const exporter = createObservability(config, { home: exportHome, requireAuthorization: true })
  cleanups.push(() => exporter.dispose())
  const privacy = { workspace: root, privateRoots: [privateRoot], memory: false }
  const read = (id: string) => ({
    snapshot: async (_: string, toSeq: number, abort: AbortSignal) => {
      const opened = (await backend(id, 'snapshot.open', { toSeq }, abort)) as { leaseId: string }
      return {
        scan: (query: unknown, inner: AbortSignal) =>
          backend(id, 'snapshot.scan', { leaseId: opened.leaseId, query }, inner),
        integrityAt: (seq: number, inner: AbortSignal) =>
          backend(id, 'snapshot.integrity', { leaseId: opened.leaseId, seq }, inner),
        close: async () => {
          await backend(id, 'snapshot.close', { leaseId: opened.leaseId }, signal)
        },
      }
    },
  })
  const target = async (turnStartSeq: number) => ({
    grant,
    turnStartSeq,
    turnId: sha256Hex(jcs([grant.streamId, turnStartSeq])),
    sourceProof: {
      throughSeq: turnStartSeq,
      integrityDigest: (await backend('s', 'integrityAt', { seq: turnStartSeq }, signal)) as string,
    },
  })
  return {
    host,
    parent,
    grant,
    children,
    exporter,
    health: () => exporterHealth(exporter),
    collector,
    sourceCurrent,
    command,
    backend,
    read,
    target,
    /** One real parent turn: the model calls each listed tool, then answers with text. */
    turn(
      tools: readonly string[],
      gates: { before?: () => Promise<void>; after?: () => Promise<void> } = {},
    ) {
      steps.push(...tools.map((tool) => ({ tool })), { text: 'parent done' })
      Object.assign(hooks, gates)
      return (async () => {
        await parent.enqueue('next-turn', { actor: parent.d.actor, content: [{ type: 'text', text: 'go' }] })
        return parent.run({ until: 'turn-end', signal })
      })()
    },
    async lastTurnStart() {
      const last = (await parent.scan({ type: 'turn/start', toSeq: parent.lastSeq })).at(-1)
      if (!last) throw Error('missing turn start')
      return last.seq
    },
    origins: () => parent.scan({ type: 'x/observer/child-origin', toSeq: parent.lastSeq }),
    /** Root admission for the turn starting at `turnStartSeq`, through the actual Host backend. */
    async admit(turnStartSeq: number) {
      return (await backend('s', 'otlp.root', await target(turnStartSeq), signal)) as Root
    },
    bind(admitted: Root) {
      if (!admitted.sourceBinding || !admitted.grantActorDigest) return
      return sourceCurrent.bind('s', grant, admitted.sourceBinding, admitted.grantActorDigest)
    },
    /** The capture scope the Worker context builds over one installed binding. */
    scope(binding: Binding): ObservabilityExportScope {
      return Object.freeze({
        signal: binding.signal,
        destinationKey: observabilityDestinationKey(config),
        authorizeSend: async () => {},
        beforeSend: () => binding.current() === true,
      })
    },
    /** Feeds the committed rows through the mandatory filter into the real exporter, as the feed does. */
    async capture(scope: ObservabilityExportScope, fromSeq: number) {
      const rows = (await parent.scan({ fromSeq, toSeq: parent.lastSeq })) as EventEnvelope[]
      for (const row of rows) {
        const event = filterObserverEvent(row, privacy, false)?.event
        if (event) exporter.observe('s', event, { scope })
      }
      return parent.lastSeq
    },
    /** The real owner reconciliation that runs origin repair and its witness. */
    repair: () => command('s', 'reconcileLocal', {}, local),
    spans() {
      return collector.requests.flatMap((request) =>
        ((request.body.resourceSpans as { scopeSpans: { spans: { name: string }[] }[] }[]) ?? []).flatMap(
          (resource) => resource.scopeSpans.flatMap((scope) => scope.spans.map((span) => span.name)),
        ),
      )
    },
  }
}
type Parent = Awaited<ReturnType<typeof grantedParent>>

/** Admits and binds the live turn while its spawning tool waits, then queues the rows so far. */
async function bindLiveTurn(f: Parent) {
  const start = await f.lastTurnStart()
  const admitted = await f.admit(start)
  expect(admitted).toMatchObject({ supported: true, sourceBinding: expect.any(String) })
  const binding = f.bind(admitted)
  if (!binding) throw Error('missing published binding')
  const scope = f.scope(binding)
  const next = (await f.capture(scope, start)) + 1
  return { start, binding, scope, next }
}

it('F1/F2/F4 keeps a granted parent turn, its queued records and the rest of the turn when it spawns children', async () => {
  const f = await grantedParent()
  // Turn 1 spawns twice; its scope was published before the first origin.
  const first = gate()
  const running = f.turn(['spawn_child', 'spawn_child'], { before: first.wait })
  await first.entered
  const live = await bindLiveTurn(f)
  const queued = f.health().queued
  expect(queued).toBeGreaterThan(0)
  first.open()
  expect(await running).toMatchObject({ reason: 'completed' })
  expect(await f.origins()).toHaveLength(2)
  // 4c.1 on the old code: the first origin aborts the scope and purges these queued rows.
  expect(f.health()).toMatchObject({ queued, dropped: 0 })
  expect(live.binding.signal.aborted).toBe(false)
  expect(live.binding.current()).toBe(true)
  // Every row after the origins (tool results, step and turn end) is still captured.
  await f.capture(live.scope, live.next)
  expect(f.health().dropped).toBe(0)
  expect(f.health().queued).toBeGreaterThan(queued)
  // C2: nothing is sent early; the queued rows wait for their batch.
  expect(f.collector.requests).toEqual([])
  // m1: the witness completing after the turn never fails the binding.
  await f.repair()
  expect(live.binding.current()).toBe(true)

  // Turn 2 is admitted with turn 1's witnessed origins in its prefix, spawns again, and the witness
  // completes while its tool is still running (as when a parent waits for its child).
  const second = gate(),
    witnessed = gate()
  const again = f.turn(['spawn_child'], { before: second.wait, after: witnessed.wait })
  await second.entered
  const next = await bindLiveTurn(f)
  second.open()
  await witnessed.entered
  expect(await f.origins()).toHaveLength(3)
  expect(next.binding.current()).toBe(true)
  await f.repair()
  expect(next.binding.current()).toBe(true)
  witnessed.open()
  expect(await again).toMatchObject({ reason: 'completed' })
  await f.capture(next.scope, next.next)
  expect(next.binding.signal.aborted).toBe(false)
  expect(next.binding.current()).toBe(true)
  expect(live.binding.current()).toBe(true)
  expect(f.health().dropped).toBe(0)
  await f.exporter.flush()
  const spans = f.spans()
  expect(spans.filter((name) => name === 'turn')).toHaveLength(2)
  expect(spans.filter((name) => name === 'tool')).toHaveLength(3)
  // The private origin rows, and the children they name, are never exported.
  for (const child of f.children) expect(JSON.stringify(f.collector.requests)).not.toContain(child)
  next.binding.release()
  live.binding.release()
}, 60_000)

it('F5 a next-turn admission before the witness refuses without aborting the previous turn or dropping its tail', async () => {
  const f = await grantedParent()
  const first = gate()
  const running = f.turn(['spawn_child'], { before: first.wait })
  await first.entered
  const live = await bindLiveTurn(f)
  first.open()
  await running
  await f.capture(live.scope, live.next)
  const tail = f.health().queued
  expect(tail).toBeGreaterThan(0)
  // The next turn starts while turn 1's tail is queued and its origin is not yet witnessed.
  await f.turn([])
  const start = await f.lastTurnStart()
  expect(await f.admit(start)).toEqual({ supported: false })
  expect(live.binding.signal.aborted).toBe(false)
  expect(live.binding.current()).toBe(true)
  expect(f.health()).toMatchObject({ queued: tail, dropped: 0 })
  // The witness gate is unchanged: after repair the next turn is admitted and installs.
  await f.repair()
  const admitted = await f.admit(start)
  expect(admitted).toMatchObject({ supported: true, sourceBinding: expect.any(String) })
  const next = f.bind(admitted)
  expect(next?.current()).toBe(true)
  await f.exporter.flush()
  expect(f.spans().filter((name) => name === 'turn')).toHaveLength(1)
  next?.release()
  live.binding.release()
}, 60_000)

it('F5 a revision admission during a live turn before the witness leaves the live scope intact', async () => {
  const f = await grantedParent()
  await f.turn([])
  const older = await f.lastTurnStart()
  const first = gate(),
    spawned = gate()
  const running = f.turn(['spawn_child'], { before: first.wait, after: spawned.wait })
  await first.entered
  const live = await bindLiveTurn(f)
  first.open()
  await spawned.entered
  // A late revision of the older turn is admitted while this turn's origin is unwitnessed.
  expect(await f.admit(older)).toEqual({ supported: false })
  expect(live.binding.signal.aborted).toBe(false)
  expect(live.binding.current()).toBe(true)
  spawned.open()
  expect(await running).toMatchObject({ reason: 'completed' })
  await f.capture(live.scope, live.next)
  expect(live.binding.current()).toBe(true)
  expect(f.health().dropped).toBe(0)
  // A genuine source fault still refuses and invalidates (prefix mismatch).
  const fault = await f.target(older)
  const refused = (await f.backend(
    's',
    'otlp.root',
    { ...fault, sourceProof: { ...fault.sourceProof, integrityDigest: '0'.repeat(64) } },
    signal,
  )) as Root
  expect(refused).toEqual({ supported: false })
  expect(live.binding.signal.aborted).toBe(true)
  expect(f.health().dropped).toBeGreaterThan(0)
  live.binding.release()
}, 60_000)

it('F5 an origin recorded during the second admission scan refuses at the final check without aborting the live turn', async () => {
  const f = await grantedParent()
  // Witnessed origins in the prefix, so the scan's own origin check passes.
  await f.turn(['spawn_child'])
  await f.repair()
  const first = gate(),
    spawned = gate()
  const running = f.turn(['spawn_child'], { before: first.wait, after: spawned.wait })
  await first.entered
  const live = await bindLiveTurn(f)
  let opened = 0,
    release!: () => void,
    entered!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  gates.push(() => release())
  const closing = new Promise<void>((resolve) => {
    entered = resolve
  })
  const source = f.read('s')
  const heldSource = {
    snapshot: async (id: string, toSeq: number, abort: AbortSignal) => {
      const snapshot = await source.snapshot(id, toSeq, abort)
      const ordinal = ++opened
      return {
        ...snapshot,
        close: async () => {
          if (ordinal === 2) {
            entered()
            await held
          }
          await snapshot.close()
        },
      }
    },
  } as unknown as ObserverReadPort
  const admission = readObserverRoot(
    {
      kernel: f.host.kernel,
      sourceCurrent: f.sourceCurrent,
      root: async () => f.parent,
    },
    heldSource,
    's',
    signal,
    await f.target(live.start),
  )
  await closing
  first.open()
  await spawned.entered
  release()
  const result = await admission
  expect(result.supported).toBe(false)
  expect(live.binding.signal.aborted).toBe(false)
  expect(live.binding.current()).toBe(true)
  spawned.open()
  await running
  expect(live.binding.current()).toBe(true)
  live.binding.release()
}, 60_000)

it('F6 never publishes across an origin appended after the head read, even with no origin in the prefix', async () => {
  const f = await grantedParent()
  const first = gate(),
    spawned = gate()
  const running = f.turn(['spawn_child'], { before: first.wait, after: spawned.wait })
  await first.entered
  const start = await f.lastTurnStart()
  expect(await f.origins()).toEqual([])
  let release!: () => void, entered!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  gates.push(() => release())
  const closing = new Promise<void>((resolve) => {
    entered = resolve
  })
  const source = f.read('s')
  let opened = 0
  const heldSource = {
    snapshot: async (id: string, toSeq: number, abort: AbortSignal) => {
      const snapshot = await source.snapshot(id, toSeq, abort)
      const ordinal = ++opened
      return {
        ...snapshot,
        close: async () => {
          if (ordinal === 1) {
            entered()
            await held
          }
          await snapshot.close()
        },
      }
    },
  } as unknown as ObserverReadPort
  const admission = readObserverRoot(
    { kernel: f.host.kernel, sourceCurrent: f.sourceCurrent, root: async () => f.parent },
    heldSource,
    's',
    signal,
    await f.target(start),
  )
  // The head is read and scanned; the origin lands before publication.
  await closing
  first.open()
  await spawned.entered
  expect(await f.origins()).toHaveLength(1)
  release()
  const result = (await admission) as Root
  expect(result.sourceBinding).toBeUndefined()
  spawned.open()
  await running
  // Later polls install only after the witness.
  expect(await f.admit(start)).toEqual({ supported: false })
  await f.repair()
  const admitted = await f.admit(start)
  expect(admitted.sourceBinding).toEqual(expect.any(String))
  const binding = f.bind(admitted)
  expect(binding?.current()).toBe(true)
  binding?.release()
}, 60_000)

it('F3 keeps the witness gates: no new scope, no activate and no Task 6 admission until repair', async () => {
  const f = await grantedParent()
  await f.turn(['spawn_child'])
  await f.turn([])
  const start = await f.lastTurnStart()
  expect(await f.admit(start)).toEqual({ supported: false })
  await expect(
    f.command(
      's',
      'activate',
      { channel: 'otlp', destinationId: 'synthetic', expectedPolicyRevision: 1 },
      owner,
    ),
  ).rejects.toThrow('observerContinuityUnavailable')
  await expect(
    f.command(
      's',
      'admitRequest',
      { grant: { ...f.grant, channel: 'usage' }, attempt: 'during-repair' },
      owner,
    ),
  ).rejects.toThrow('observerContinuityUnavailable')
  const batch = {
    version: 'agh-observer-ingest/1',
    destinationId: 'synthetic',
    streamId: f.grant.streamId,
    epoch: 1,
    batchId: 'c'.repeat(64),
  }
  const delivery = f.host.observerDelivery
  if (!delivery) throw Error('missing actual Observer delivery')
  await expect(
    delivery(
      's',
      'prepare',
      {
        ...batch,
        rulesDigest: f.grant.rulesDigest,
        firstPreparedAt: new Date(0).toISOString(),
        channel: 'usage',
        records: [],
      } as never,
      owner,
    ).result,
  ).rejects.toThrow('observerContinuityUnavailable')
  await expect(
    delivery('s', 'acknowledge', { ...batch, durable: true, channel: 'usage', accepted: [] } as never, owner)
      .result,
  ).rejects.toThrow('observerReceiptUnverified')
  await f.repair()
  const admitted = await f.admit(start)
  expect(admitted).toMatchObject({ supported: true, sourceBinding: expect.any(String) })
  // The Task 6 fence lifted: the same request now reaches the grant check instead.
  await expect(
    f.command(
      's',
      'admitRequest',
      { grant: { ...f.grant, channel: 'usage' }, attempt: 'after-repair' },
      owner,
    ),
  ).rejects.toThrow('observerGrantInactive')
}, 60_000)

/** A live session stand-in whose committed-row notifications the test delivers. */
function notifiedSession() {
  const listeners = new Set<(events: readonly Readonly<EventEnvelope>[]) => void>()
  const session = {
    key: 's',
    closingOrClosed: false,
    onAppended(listener: (events: readonly Readonly<EventEnvelope>[]) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    session,
    kernel: { get: (id: string) => (id === 's' ? session : undefined) },
    append: (...events: Readonly<EventEnvelope>[]) => {
      for (const listener of listeners) listener(events)
    },
  }
}
const hex = (c: string) => c.repeat(64)
const otlpGrant: ObserverGrant = {
  channel: 'otlp',
  destinationId: 'synthetic',
  streamId: 'stream',
  epoch: 1,
  grantCut: 3,
  policyRevision: 1,
  rulesDigest: hex('a'),
  rulesEventSeq: 2,
  continuityId: 'witness',
}
const origin = {
  schemaVersion: 2,
  childSessionId: 's/child',
  creationId: 'creation',
  parentLane: 'main',
  parentPhysicalTurn: 1,
  parentTurnStartSeq: 4,
  parentTurnStartedAt: new Date(0).toISOString(),
  parentStepStartSeq: null,
  parentSourceCut: 5,
  parentSourceDigest: hex('b'),
  parentIntentRecordedAt: new Date(0).toISOString(),
  source: { kind: 'loop', invocationId: 'call', intentSeq: 5 },
}
const row = (type: string, data: unknown, fields: Partial<EventEnvelope> = {}) =>
  ({
    v: 1,
    id: '00000000000000000000000000',
    seq: 9,
    ts: new Date(0).toISOString(),
    type,
    data,
    actor,
    origin: 'system',
    trust: 'trusted',
    lane: 'main',
    ...fields,
  }) as unknown as EventEnvelope
const usageGrant = { ...otlpGrant, channel: 'usage' }
const ingest = { version: 'agh-observer-ingest/1', destinationId: 'synthetic', streamId: 'stream', epoch: 1 }
const controls = {
  identity: row('x/observer/identity', { streamId: 'other', rulesDigest: hex('a'), rulesEventSeq: 2 }),
  'local-admission': row('x/observer/local-admission', {
    schemaVersion: 1,
    rulesEventSeq: 2,
    identitySeq: 3,
    rulesDigest: hex('a'),
  }),
  rules: row('x/observer/rules', { rules, rulesDigest: hex('a') }),
  'rules-boundary': row('x/observer/rules-boundary', { rulesDigest: hex('a'), effectiveAfterSeq: 8 }),
  'rebuild-binding': row('x/observer/rebuild-binding', { rulesDigest: hex('a'), fromSeq: 1, toSeq: 8 }),
  'otlp grant': row('x/observer/grant', { ...otlpGrant, epoch: 2 }),
  'otlp revoke': row('x/observer/revoke', {
    channel: 'otlp',
    destinationId: 'synthetic',
    streamId: 'stream',
    epoch: 2,
    policyRevision: 1,
    reason: 'owner',
  }),
  'otlp prepared (invalid)': row('x/observer/prepared', { ...ingest, channel: 'otlp' }),
  'otlp receipt (invalid)': row('x/observer/receipt', { ...ingest, channel: 'otlp' }),
  'unknown control': row('x/observer/foreign-control', {}),
  'origin untrusted': row('x/observer/child-origin', origin, { trust: 'untrusted' } as never),
  'origin model': row('x/observer/child-origin', origin, { origin: 'model' } as never),
  'origin lane': row('x/observer/child-origin', origin, { lane: 'side' } as never),
  'origin schema': row('x/observer/child-origin', { ...origin, extra: true }),
}
const unrelated = {
  'valid origin': row('x/observer/child-origin', origin),
  'usage grant': row('x/observer/grant', usageGrant),
  'usage revoke': row('x/observer/revoke', {
    channel: 'usage',
    destinationId: 'synthetic',
    streamId: 'stream',
    epoch: 2,
    policyRevision: 1,
    reason: 'owner',
  }),
  'usage prepared': row('x/observer/prepared', {
    ...ingest,
    batchId: hex('c'),
    rulesDigest: hex('a'),
    firstPreparedAt: new Date(0).toISOString(),
    channel: 'usage',
    records: [],
  }),
  'usage receipt': row('x/observer/receipt', {
    ...ingest,
    batchId: hex('c'),
    durable: true,
    channel: 'usage',
    accepted: [],
  }),
  'ordinary row': row('turn/start', { turn: 2, trigger: 'prompt' }),
}
/** A published, bound OTLP binding; with `withOrigins` its prefix held a witnessed origin. */
async function boundSource(withOrigins = false) {
  const live = notifiedSession(),
    lifetime = new AbortController(),
    origins = createObserverOriginState(),
    ownerKey = {}
  origins.bindOwner(() => ownerKey)
  if (withOrigins) {
    const marked = origins.capture(live.session as never, 'origin')(1)
    origins.complete(live.session as never, marked, { throughSeq: 1, integrityDigest: hex('f') })
  }
  const source = createObserverSourceCurrent(live.kernel as never, lifetime.signal, origins)
  cleanups.push(async () => lifetime.abort())
  const token = source.begin('s', live.session as never)
  const actorDigest = hex('d')
  const published = token.publish(otlpGrant, hex('e'), actorDigest, withOrigins)
  const binding = published ? source.bind('s', otlpGrant, published, actorDigest) : undefined
  if (!binding?.current()) throw Error('missing published binding')
  const home = privateTempRoot('observer-spawn-control-')
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const collector = await memoryCollector()
  cleanups.push(() => collector.close())
  const config = { enabled: true, endpoint: collector.endpoint, batchMs: 30_000 }
  const exporter = createObservability(config, { home, requireAuthorization: true })
  cleanups.push(() => exporter.dispose())
  const scope = Object.freeze({
    signal: binding.signal,
    destinationKey: observabilityDestinationKey(config),
    authorizeSend: async () => {},
    beforeSend: () => binding.current() === true,
  })
  const capture = (seq: number, type: string, data: unknown) =>
    exporter.observe('s', row(type, data, { seq, origin: 'model' } as never), { scope })
  capture(1, 'turn/start', { turn: 1, trigger: 'prompt' })
  capture(2, 'request/header', { model: 'm' })
  capture(3, 'assistant/message', { content: 'queued' })
  const health = () => exporterHealth(exporter)
  const { queued, dropped } = health()
  expect(queued).toBeGreaterThan(0)
  expect(dropped).toBe(0)
  return { ...live, origins, binding, health, capture, queued }
}

it.each(Object.keys(controls) as (keyof typeof controls)[])(
  'F3 every other Observer control and any invalid origin row still aborts and purges (%s)',
  async (name) => {
    const f = await boundSource()
    f.append(controls[name])
    expect(f.binding.signal.aborted).toBe(true)
    expect(f.binding.current()).toBe(false)
    expect(f.health()).toMatchObject({ queued: 0, dropped: f.queued })
    f.capture(4, 'turn/end', { reason: 'completed' })
    expect(f.health().dropped).toBe(f.queued + 1)
  },
)

it.each(Object.keys(unrelated) as (keyof typeof unrelated)[])(
  'F1 a valid origin, like other non-OTLP rows, leaves the published binding and its queue (%s)',
  async (name) => {
    const f = await boundSource()
    f.append(unrelated[name])
    expect(f.binding.signal.aborted).toBe(false)
    expect(f.binding.current()).toBe(true)
    f.capture(4, 'turn/end', { reason: 'completed' })
    expect(f.health()).toMatchObject({ dropped: 0 })
    expect(f.health().queued).toBeGreaterThan(f.queued)
  },
)

it.each([false, true])(
  'F2 origin marks and witness completion keep a published binding (prefix origins=%s)',
  async (withOrigins) => {
    const f = await boundSource(withOrigins)
    const session = f.session as never
    // An origin mark (the writer's cause) and its witness completion.
    const marked = f.origins.capture(session, 'origin')(9)
    expect(f.binding.current()).toBe(true)
    expect(f.origins.complete(session, marked, { throughSeq: 9, integrityDigest: hex('f') })).toBe(true)
    expect(f.binding.current()).toBe(true)
    f.origins.capture(session, 'origin')(10)
    expect(f.binding.current()).toBe(true)
  },
)

it.each([false, true])(
  'F2 a rebind restore or birth seeding mark fails only a binding whose prefix held origins (prefix origins=%s)',
  async (withOrigins) => {
    // A binding with no origin in its prefix never depended on origin state: a woken session's
    // first repair (owner restore, then an 'other' mark) must not fail it mid-turn.
    const f = await boundSource(withOrigins)
    f.origins.mark(f.session as never, 10)
    expect(f.binding.current()).toBe(!withOrigins)
    expect(f.binding.signal.aborted).toBe(false)
  },
)

it('F2 a recognized replacement of the session object fails a binding whose prefix held origins', async () => {
  const f = await boundSource(true)
  f.origins.get({ ...f.session } as never)
  expect(f.binding.current()).toBe(false)
})
