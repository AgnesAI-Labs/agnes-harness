import { isHarnessNote } from '@agnes/protocol'
import { homedir } from 'node:os'
import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { projectTreeSpend, scanAll, scanPages } from '@agnes/host'
import { redactSessionEvents } from '@agnes/observability'
import {
  type EventEnvelope,
  rpcError,
  type SessionIdParams,
  type ShareCreateParams,
  type ShareOpenParams,
  type ShareRevokeParams,
} from '@agnes/protocol'
import type { SessionEntry } from '../sessions.js'
import { ShareStore, SNAPSHOT_BYTES } from './share-store.js'

export { ShareStore }

type Access = {
  registry: { require(key: string): SessionEntry }
  extraRoots(key: string): readonly string[]
  workspaceRoot(key: string): string | undefined
  owner(method: string, session: string, call: CallContext): void
}

function publicEvent(row: EventEnvelope, memoryPrivate: boolean): EventEnvelope {
  const shell = {
    seq: row.seq,
    id: row.id,
    ts: row.ts,
    actor: { id: 'redacted', org: 'redacted', role: 'redacted', deptPath: [], attrs: {} },
    origin: 'system' as const,
    trust: row.trust,
  }
  const data = row.data as {
    content?: Array<{ type: string; text?: string }>
    stopReason?: string
    system?: unknown
    kind?: string
  } | null
  if (
    !memoryPrivate &&
    (row.type === 'user/message' || row.type === 'assistant/message') &&
    !data?.system &&
    !isHarnessNote(data?.kind)
  ) {
    const content =
      data?.content?.flatMap((block) =>
        block.type === 'text' && typeof block.text === 'string' ? [{ type: 'text', text: block.text }] : [],
      ) ?? []
    if (content.length) {
      const joined = [{ type: 'text', text: content.map((block) => block.text).join('') }]
      return {
        ...shell,
        type: row.type,
        data:
          row.type === 'assistant/message'
            ? { content: joined, stopReason: data?.stopReason ?? 'error' }
            : { content: joined },
      }
    }
  }
  return { ...shell, type: 'x/observability/redacted-event', ignorable: true, data: { reason: 'omitted' } }
}

export function registerSessionSharing(ep: LocalEndpoint, store: ShareStore, deps: Access) {
  function owner(method: string, session: string, call: CallContext) {
    try {
      if (call.conn.authKind !== 'local' || call.conn.credentialKind !== 'local') throw new Error()
      deps.owner(method, session, call)
    } catch {
      throw rpcError('CAPABILITY_DENIED')
    }
  }
  ep.register('_agnes/v1/session.share.create', async (params, call) => {
    const { sessionId, ttlSeconds = 3600 } = params as ShareCreateParams
    owner('session.share.create', sessionId, call)
    const { session } = deps.registry.require(sessionId)
    await session.requireVerifiedHistory()
    const upto = session.lastSeq
    const memoryPrivate = (await session.scan({ type: 'x/core/memory-private', limit: 1 })).length > 0
    const workspaceRoot = deps.workspaceRoot(sessionId)
    const rules = {
      secrets: true,
      pii: true,
      paths: {
        home: homedir(),
        extraRoots: deps.extraRoots(sessionId),
        ...(workspaceRoot ? { workspaceRoot } : {}),
      },
      custom: [],
    }
    const events: EventEnvelope[] = []
    let bytes = 2
    for await (const page of scanPages((q) => session.scan(q), { toSeq: upto }, 64)) {
      call.signal.throwIfAborted()
      for (const row of redactSessionEvents(
        page.map((r) => publicEvent(r, memoryPrivate)),
        rules,
      )) {
        bytes += Buffer.byteLength(JSON.stringify(row)) + (events.length ? 1 : 0)
        if (bytes > SNAPSHOT_BYTES) throw rpcError('CAPABILITY_DENIED', { reason: 'snapshot size limit' })
        events.push(row)
      }
    }
    owner('session.share.create', sessionId, call)
    const result = store.create(sessionId, events, ttlSeconds)
    call.beforeRespond?.(() => store.assertShareCurrent(result.snapshot.shareId))
    return result
  })
  ep.register('_agnes/v1/session.share.open', async (params, call) => {
    if (!call.conn.initialized || !call.conn.authKind || !call.conn.credentialKind)
      throw rpcError('CAPABILITY_DENIED')
    const { shareId, token } = params as ShareOpenParams
    const snapshot = store.open(shareId, token, call.conn.principalId)
    call.beforeRespond?.(() => store.assertShareCurrent(shareId))
    return snapshot
  })
  ep.register('_agnes/v1/session.share.revoke', async (params, call) => {
    const { sessionId, shareId } = params as ShareRevokeParams
    owner('session.share.revoke', sessionId, call)
    store.revoke(sessionId, shareId)
    return {}
  })
  ep.register('_agnes/v1/session.share.audit', async (params, call) => {
    const { sessionId } = params as SessionIdParams
    owner('session.share.audit', sessionId, call)
    return { entries: store.audit(sessionId) }
  })
  ep.register('_agnes/v1/session.treeUsage', async (params, call) => {
    const { sessionId } = params as SessionIdParams
    deps.owner('session.treeUsage', sessionId, call)
    const { session } = deps.registry.require(sessionId)
    await session.requireVerifiedHistory()
    const upto = session.lastSeq
    const events = await scanAll((q) => session.scan(q), {
      toSeq: upto,
      type: ['session/start', 'cost/ledger', 'subagent/cost', 'x/core/subagent-cost-detail'],
    })
    const { treeTotals, treeCost, treeBillingComplete, byChild } = projectTreeSpend(events, upto)
    deps.owner('session.treeUsage', sessionId, call)
    return { treeTotals, ...(treeCost ? { treeCost } : {}), treeBillingComplete, byChild }
  })
}
