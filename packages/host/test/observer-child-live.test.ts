import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import {
  type EventEnvelope,
  type InferenceEvent,
  type JsonValue,
  jcs,
  type ObserverGrant,
  type ObserverProjectionRules,
  type Provider,
  type RequestBody,
  sha256Hex,
} from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { observerOwnBirth } from '../src/runtime/services/observer-own-birth.js'
import { createTestHost } from '../testkit/index.js'

const baseDir = fileURLToPath(new URL('../../base', import.meta.url))
const signal = new AbortController().signal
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
const actor = { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} }
const cleanups: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const text = (value: string): InferenceEvent[] => [
  { type: 'text_delta', delta: value },
  { type: 'done', reason: 'stop' },
]
const tool = (name: string, args: Record<string, JsonValue>): InferenceEvent[] => [
  { type: 'toolcall_end', call: { toolUseId: '', name, args, ordinal: 0 }, via: 'native' },
  { type: 'done', reason: 'toolUse' },
]

/** A real Host with Base `subagent_spawn` (always resident) and the default loop; no fake child. */
async function residentChild(spawns = 1) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agnes-observer-child-')))
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  const models = [fakeModel({ route: 'gw', id: 'm1' })]
  const parent = new ScriptedProvider({
    models,
    scripts: [
      tool('tool_describe', { name: 'subagent_spawn' }),
      ...Array.from({ length: spawns }, (_, n) =>
        tool('subagent_spawn', { task: `child task ${n}`, isolation: 'shared', wait: true }),
      ),
      text('parent completed'),
    ],
    onExhausted: 'error',
  })
  const child = new ScriptedProvider({
    models,
    scripts: [text('first child turn'), text('second child turn'), text('third child turn')],
    onExhausted: 'error',
  })
  const provider: Provider = {
    models: () => models,
    infer: (request: RequestBody, options) =>
      (request.sessionKey === 'parent' ? parent : child).infer(request, options),
  }
  const enrolled = new Map<string, string>()
  const { host } = await createTestHost({
    dataDir,
    packageDirs: { '@agnes/base': baseDir },
    provider,
    disableSessionTitle: true,
    limits: { 'lease.ttl_ms': 14_400_000 },
    observer: {
      privateRoot: join(dataDir, 'outside'),
      rules: () => rules,
      authorize: async () => ({
        actor,
        policy: {
          revision: 0,
          telemetryDisabled: false,
          destinations: [{ channel: 'otlp', destinationId: 'synthetic' }],
        },
      }),
      continuity: {
        inspect: async (id) =>
          enrolled.has(id)
            ? { state: 'continuous', continuityId: 'synthetic' }
            : { state: 'continuationRequired' },
        enroll: async (id, stream) => {
          enrolled.set(id, stream)
        },
        witness: async () => {},
      },
      integrityAt: async () => 'a'.repeat(64),
      fenceRequests() {},
    },
  })
  cleanups.push(() => host.close())
  const binding = host.acceptWorkspaceBinding(
    { version: 1, sessionKey: 'parent', workspaceId: 'a'.repeat(64), revision: 1, canonicalRoot: dataDir },
    'parent',
  )
  const session = await host.createSession({ key: 'parent', binding })
  const backend = host.observerBackend,
    observer = host.observerCommand
  if (!backend || !observer) throw Error('missing actual Observer ports')
  const command = (id: string, operation: Parameters<typeof observer>[1], input: unknown) =>
    observer(id, operation, input, { credential: 'owner', signal })
  // As for an admitted parent: its rules are in the prefix every child inherits.
  await command('parent', 'installRules', { rulesVersion: 'v1' })
  await session.enqueue('next-turn', {
    content: [{ type: 'text', text: 'delegate the task' }],
    actor: session.d.actor,
    kind: 'prompt',
  })
  expect(await session.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
  const listing = (await session.d.children.list?.()) ?? []
  expect(listing).toHaveLength(spawns)
  const keys = listing.map((entry) => entry.id)
  for (const key of keys) expect(host.kernel.get(key)).toBeDefined()
  return { host, session, keys, backend, command }
}

it('A1 reads a live Base-spawned resident child without opening or waking anything', async () => {
  const { host, keys, backend } = await residentChild()
  const key = keys[0]!
  const child = host.kernel.get(key)!
  const live = await backend(key, 'otlp.child', { version: 1, childSessionId: key }, signal)
  const record = await (
    child.d.log.storage as unknown as { lookupByKey(id: string): Promise<Record<string, unknown>> }
  ).lookupByKey(key)
  expect(live).toEqual({
    version: 1,
    childSessionId: key,
    parentSessionId: 'parent',
    creationId: record.creationId,
    kind: 'spawn',
    boundarySeq: child.d.log.parent!.boundarySeq,
    childIncarnation: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  // The same live object keeps its incarnation; it is never derived from ledger JSON.
  expect(await backend(key, 'otlp.child', { version: 1, childSessionId: key }, signal)).toEqual(live)
  for (const input of [
    { version: 1, childSessionId: 'parent' },
    { version: 2, childSessionId: key },
    { version: 1, childSessionId: key, extra: true },
    { version: 1 },
  ])
    await expect(backend(key, 'otlp.child', input, signal)).rejects.toThrow('observerSourceUnsupported')
  // A root, an unknown id and a closed child are not live children.
  await expect(
    backend('parent', 'otlp.child', { version: 1, childSessionId: 'parent' }, signal),
  ).rejects.toThrow('observerSourceUnsupported')
  await expect(
    backend('parent/unknown', 'otlp.child', { version: 1, childSessionId: 'parent/unknown' }, signal),
  ).rejects.toThrow('observerSourceUnsupported')
  await child.close()
  await expect(backend(key, 'otlp.child', { version: 1, childSessionId: key }, signal)).rejects.toThrow(
    'observerSourceUnsupported',
  )
}, 60_000)

it('A7 admits a resident child only through its own delegated birth, independent grant and eligible later turn', async () => {
  const { host, session, keys, backend, command } = await residentChild()
  const key = keys[0]!
  const live = (await backend(key, 'otlp.child', { version: 1, childSessionId: key }, signal)) as {
    childIncarnation: string
  }
  const child = { parentSessionId: 'parent', childIncarnation: live.childIncarnation }
  // Before its own continuity, neither the ordinary nor the child root admits it.
  expect(await backend(key, 'otlp.root', {}, signal)).toEqual({ supported: false })
  expect(await backend(key, 'otlp.root', { child }, signal)).toEqual({ supported: false })
  await command(key, 'enrollContinuation', { reason: 'fork', expectedPolicyRevision: 0 })
  await command(key, 'installRules', { rulesVersion: 'v1' })
  await command(key, 'reconcileLocal', {})
  const grant = (await command(key, 'activate', {
    channel: 'otlp',
    destinationId: 'synthetic',
    expectedPolicyRevision: 0,
  })) as ObserverGrant
  const admitted = await backend(key, 'otlp.root', { child }, signal)
  expect(admitted).toMatchObject({ supported: true, grant, sourceBinding: expect.any(String) })
  // Ordinary root admission still refuses a delegated child.
  expect(await backend(key, 'otlp.root', {}, signal)).toEqual({ supported: false })
  // A wrong parent or incarnation, or a malformed target, is refused.
  for (const target of [
    { parentSessionId: 'other', childIncarnation: live.childIncarnation },
    { parentSessionId: 'parent', childIncarnation: 'f'.repeat(64) },
  ])
    expect(await backend(key, 'otlp.root', { child: target }, signal)).toEqual({ supported: false })
  expect(await backend(key, 'otlp.root', { child: { ...child, extra: 1 } }, signal)).toEqual({
    supported: false,
  })
  // The parent is no child of anyone.
  expect(
    await backend(
      'parent',
      'otlp.root',
      { child: { parentSessionId: 'parent', childIncarnation: live.childIncarnation } },
      signal,
    ),
  ).toEqual({ supported: false })
  // The child's first turn ran before its grant: never eligible.
  const rows = await host.readSessionRows(key, { fromSeq: 1, limit: 512 })
  const own = rows.filter((row) => row.seq > host.kernel.get(key)!.d.log.parent!.boundarySeq)
  const first = own.find((row) => row.type === 'turn/start')!
  const turn = (start: EventEnvelope) => ({
    grant,
    turnStartSeq: start.seq,
    turnId: sha256Hex(jcs([grant.streamId, start.seq])),
    sourceProof: {
      throughSeq: (admitted as { throughSeq: number }).throughSeq,
      integrityDigest: (admitted as { integrityDigest: string }).integrityDigest,
    },
    child,
  })
  expect(first.seq).toBeLessThan(grant.grantCut)
  expect(await backend(key, 'otlp.root', turn(first), signal)).toEqual({ supported: false })
  // A later original turn, started by the parent's real subagent_send_message, is eligible.
  const sent = await session.d.children.sendMessage?.(key, 'continue', signal)
  expect(sent).toBeDefined()
  const settled = async () => {
    for (let n = 0; n < 200; n++) {
      const all = await host.readSessionRows(key, { fromSeq: grant.grantCut + 1, limit: 512 })
      const start = all.find((row) => row.type === 'turn/start')
      if (start && all.some((row) => row.type === 'turn/end' && row.seq > start.seq)) return start
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw Error('child turn did not finish')
  }
  const later = await settled()
  const current = (await backend(key, 'otlp.root', { child }, signal)) as {
    throughSeq: number
    integrityDigest: string
  }
  expect(
    await backend(
      key,
      'otlp.root',
      {
        ...turn(later),
        sourceProof: { throughSeq: current.throughSeq, integrityDigest: current.integrityDigest },
      },
      signal,
    ),
  ).toMatchObject({ supported: true, grant })
}, 60_000)

it('A7 folds a delegated own birth only when delegation, parent and boundary equal the task record', () => {
  const parent = { key: 'parent', boundarySeq: 4 }
  const expected = { kind: 'spawn' as const, creationId: 'parent:main:t1:1' }
  const start = (data: Record<string, unknown>) =>
    ({
      seq: 5,
      type: 'session/start',
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
      actor,
      data: {
        key: 'parent/c',
        parent,
        delegation: { ...expected, rootTaskId: 'r', generationDepth: 1 },
        ...data,
      },
    }) as unknown as EventEnvelope
  expect(observerOwnBirth('parent/c', parent, expected).fold(start({}))).toBe(true)
  for (const data of [
    { delegation: { ...expected, creationId: 'other' } },
    { delegation: { ...expected, kind: 'fork' } },
    { delegation: undefined },
    { parent: { key: 'other', boundarySeq: 4 } },
    { parent: { key: 'parent', boundarySeq: 3 } },
  ])
    expect(() => observerOwnBirth('parent/c', parent, expected).fold(start(data))).toThrow(
      'observerSourceUnsupported',
    )
  // Without the record's delegation, the ordinary root fold still refuses any delegation.
  expect(() => observerOwnBirth('parent/c', parent).fold(start({}))).toThrow('observerSourceUnsupported')
})
