import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultIds, Kernel, SessionLogImpl, sha256Hex } from '@agnes/core'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { createContextSpillStore, createSpillProjection } from '@agnes/host-artifacts'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { AuthDep } from '@agnes/protocol/gen/context-pipeline'
import { ev } from '../../host/test/adapters/events.js'
import { createContextRefReaders, sqliteContextPageStorage } from '../src/assemble/context-ref-reader.js'
import { createHistoryAuthority, historyBinding } from '../src/assemble/history-authorizer.js'

export const pins = {
  refs: 'scoped-v1',
  results: 'typed',
  assembly: 'layered',
  summary: 'structured-sync',
} as const
export const key = 'main-session',
  ref = 'r1.1.1',
  artifact = 'r1.1.2'
export const text = '😀e\u0301"\r\n'
export const evidence = {
  block: 0,
  spanSha: sha256Hex(text),
  byteBounds: [0, Buffer.byteLength(text)] as const,
  deps: [],
}

function retention(sourceEventId: string, stampDeps: AuthDep[], sourceKey: string | null = null) {
  return ev(
    'x/core/tool-retention',
    {
      sourceEventId,
      sourceOffset: -2,
      decision: 'inline',
      archiveState: 'absent',
      archiveEvidenceIndex: null,
      captureComplete: true,
      viewComplete: true,
      spanComplete: true,
      stamp: {
        policy: { volatility: 'immutable', rereadCost: 'cheap' },
        observedAt: new Date(0).toISOString(),
        sourceVersion: null,
        sourceKey,
        refresh: null,
        deps: stampDeps,
        archive: null,
        evidence: [{ block: 0, bytes: evidence.byteBounds, spanSha: evidence.spanSha }],
      },
    },
    { origin: 'system', ignorable: true },
  )
}

export async function issueSuccessor(log: SessionLogImpl) {
  const successor = ev('tool/result', {
    toolUseId: 'next',
    isError: false,
    content: [{ type: 'text', text }],
    authz: { decisionId: 'approved' },
    enforcement: { level: 'full', scope: [] },
  })
  await log.append(
    [
      successor,
      ev(
        'x/core/context-ref-batch',
        {
          batch: 2,
          sourceEventId: successor.id,
          sourceOffset: -1,
          entries: [{ source: 0, block: 0, byteBounds: evidence.byteBounds, spanSha: evidence.spanSha }],
        },
        { origin: 'system' },
      ),
      retention(successor.id, []),
    ],
    {
      contextAuthority: createContextAppendAuthority(
        log,
        new Map([[successor.id, { effectId: 'next', evidence: [evidence] }]]),
      ),
    },
  )
  return log.contextRef('main', 'r1.2.1')!
}

type Bound = { log: SessionLogImpl; lane: string } & ReturnType<typeof createHistoryAuthority>
type Fixture = {
  log: SessionLogImpl
  pages: ReturnType<typeof sqliteContextPageStorage>
  storage: ReturnType<typeof createSqliteStorage>
  projection: ReturnType<typeof createSpillProjection>
  pool: ReturnType<typeof createContextRefReaders>
  reader: ReturnType<Fixture['pool']['bind']>
  bound: Bound
  fork(id: string, cut: number, parent?: SessionLogImpl, legacy?: boolean): Promise<Bound>
  reopen(previous: SessionLogImpl): Promise<Bound>
  changePrincipal(): void
  revoke(): void
  renew(): void
  resume(): void
  expire(): void
  close(): Promise<void>
}
export async function fixture(
  dir: string,
  deps: AuthDep[] = [],
  objectPadding = '',
  stampDeps?: AuthDep[],
  sourceKey: string | null = null,
): Promise<Fixture> {
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  const ids = defaultIds()
  const log = await SessionLogImpl.open({
    storage,
    key,
    ids,
    writerRunId: ids.ulid(),
    clock: Date.now,
    ttlMs: 60000,
    contextPipeline: pins,
    contextStart: [
      ev(
        'session/start',
        {
          key,
          contextPipeline: pins,
          resolvedProfileHash: null,
          preset: null,
          agnesVersion: 'test',
        },
        { origin: 'system' },
      ),
    ],
  })
  const logs = [log]
  const db = new DatabaseSync(join(dir, 'sessions.db'), { readOnly: true })
  const bindings = new DatabaseSync(':memory:')
  bindings.exec(
    'CREATE TABLE context_active_owners(session_id,principal_id,parent_session_id); CREATE TABLE context_workspace_bindings(session_key,workspace_id,canonical_root,roots)',
  )
  const bound = new Map<string, { parent: string | null; forkAt: number | null }>()
  let principal = 'owner'
  let revision = 1,
    allowed = true,
    now = 1
  bound.set(key, { parent: null, forkAt: null })
  const history = createHistoryAuthority({
    storage,
    epoch: Kernel.contextHistory.authEpoch,
    binding(id) {
      const edge = bound.get(id)
      return (
        edge &&
        historyBinding({
          key: id,
          principal,
          workspace: 'w',
          root: dir,
          revision,
          extraRoots: [],
          ...edge,
        })
      )
    },
    admitView: () => allowed,
    audit: () => allowed,
  })
  const receipt = ev('tool/result', {
    toolUseId: 't',
    isError: false,
    content: [{ type: 'text', text }],
    authz: { decisionId: 'ok' },
    enforcement: { level: 'full', scope: [] },
  })
  const object = JSON.stringify([
    { type: 'text', text: 'unauthorized' + objectPadding },
    { type: 'text', text: 'X' + text + 'Y' },
  ])
  const hold = await createContextSpillStore(dir).stage(
    {
      session: key,
      incarnation: log.contextIdentity!.incarnation,
      lane: 'main',
      effectId: 'e',
      resultId: receipt.id,
    },
    object,
  )
  const json = {
    ...evidence,
    block: 1,
    byteBounds: [1, 1 + Buffer.byteLength(text)] as const,
    artifact: {
      objectSha: hold.objectSha,
      objectSize: hold.size,
      codec: 'content-json-v1' as const,
      mime: 'application/json',
    },
  }
  const approved = [
    { ...evidence, deps },
    { ...json, deps },
  ]
  const whole = await createContextSpillStore(dir).stage(
    {
      session: key,
      incarnation: log.contextIdentity!.incarnation,
      lane: 'main',
      effectId: 'e',
      resultId: receipt.id,
    },
    text,
  )
  const selections = [
    ...approved,
    {
      ...evidence,
      deps,
      artifact: {
        objectSha: whole.objectSha,
        objectSize: whole.size,
        codec: 'utf8' as const,
        mime: 'text/plain',
      },
    },
  ]
  const entries = selections.map((e, source) => ({
    source,
    block: e.block,
    spanSha: e.spanSha,
    byteBounds: e.byteBounds,
  }))
  const authority = createContextAppendAuthority(
    log,
    new Map([
      [
        receipt.id,
        {
          effectId: 'e',
          evidence: selections,
        },
      ],
    ]),
  )
  await log.append(
    [
      receipt,
      ev(
        'x/core/context-ref-batch',
        { batch: 1, sourceEventId: receipt.id, sourceOffset: -1, entries },
        { origin: 'system' },
      ),
      ...(stampDeps ? [retention(receipt.id, stampDeps, sourceKey)] : []),
    ],
    { contextAuthority: authority },
  )
  await log.fullVerified()
  const projection = createSpillProjection(dir, storage)
  const pages = sqliteContextPageStorage(db, bindings, projection.readPage)
  const pool = createContextRefReaders(pages, () => now)
  const binding = (log: SessionLogImpl): Bound => ({
    log,
    lane: 'main',
    ...history,
  })
  async function fork(id: string, cut: number, parent = log, legacy = false) {
    if (!bound.has(parent.key)) bound.set(parent.key, { parent: null, forkAt: null })
    const child = await parent.forkInto(cut, id, {
      ...(legacy ? {} : { contextPipeline: pins }),
      actor: receipt.actor,
      agnesVersion: 'test',
      preset: null,
      resolvedProfileHash: null,
      writerRunId: ids.ulid(),
      lane: 'main',
    })
    logs.push(child)
    bound.set(id, { parent: parent.key, forkAt: cut })
    await child.fullVerified()
    return binding(child)
  }
  return {
    log,
    pages,
    storage,
    projection,
    pool,
    bound: binding(log),
    fork,
    async reopen(previous: SessionLogImpl) {
      await previous.close()
      const reopened = await SessionLogImpl.open({
        storage,
        key: previous.key,
        ids,
        writerRunId: ids.ulid(),
        clock: Date.now,
        ttlMs: 60000,
      })
      logs.push(reopened)
      await reopened.fullVerified()
      return binding(reopened)
    },
    reader: pool.bind(binding(log)),
    changePrincipal: () => {
      principal = 'another'
    },
    revoke: () => {
      allowed = false
    },
    renew: () => {
      revision++
    },
    resume: () => {
      allowed = true
    },
    expire: () => {
      now += 61000
    },
    async close() {
      projection.close()
      db.close()
      bindings.close()
      for (const l of logs.reverse()) await l.close()
      await storage.close()
    },
  }
}
