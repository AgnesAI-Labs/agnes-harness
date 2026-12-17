import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Event, type EventInput } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import { sessionIdentity } from '../../loop/scope.js'
import { type ContextHistory, freezeContextHistory } from '../../request/context-history.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import { modelVisibleTool } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'

import { receiverForDispatch } from './action-outcome.js'
import { callHeader, callImageInput, disclosureIdentity } from './request-offer.js'

const EVENT = 'x/core/tool-disclosed'
const loaded = new WeakMap<object, { names: Set<string>; describes?: Map<string, number> }>()

export function loadedToolNames(s: SessionImpl): ReadonlySet<string> {
  return loaded.get(sessionIdentity(s))?.names ?? new Set<string>()
}

/** Only a settled, verified layered describe can supply the original request for companions. */
export function confirmedDescribes(s: SessionImpl) {
  return loaded.get(sessionIdentity(s))?.describes
}

type DescribeClaim = { name: string; effectId: string; argsSeq: number; toolUseId: string }
function describeClaim(s: SessionImpl, history: ContextHistory, name: string): DescribeClaim | undefined {
  const defs = s.turn!.snapshot.byName
  for (const effect of s.state.pendingEffects.values()) {
    if (effect.kind !== 'tool' || effect.tool?.name !== 'tool_describe' || !effect.argsSeq) continue
    const row = history.rows.get(effect.argsSeq)
    const call = row?.event.data as
      | { args?: { name?: string }; name?: string; definitionFingerprint?: string; toolUseId?: string }
      | undefined
    if (
      row?.origin.incarnation !== history.incarnation ||
      row.event.type !== 'tool/call' ||
      row.event.origin !== 'model' ||
      row.event.trust !== 'trusted' ||
      call?.name !== 'tool_describe' ||
      call.toolUseId !== effect.tool.toolUseId ||
      call.definitionFingerprint !== defs.get('tool_describe')?.definitionFingerprint
    )
      continue
    const argument = call.args?.name
    if (!argument) continue
    const candidates = defs.has(argument)
      ? [argument]
      : [...defs.keys()].filter((k) => k.startsWith('mcp__') && k.slice(k.indexOf('__', 5) + 2) === argument)
    if (candidates.length === 1 && candidates[0] === name) {
      const target = disclosureIdentity(defs.get(name))
      if (
        !callHeader(history, row.event)?.some(
          (d) => d.decision === 'deferred-definition' && d.reason === target,
        )
      )
        return
      return { name, effectId: effect.effectId, argsSeq: effect.argsSeq, toolUseId: effect.tool.toolUseId }
    }
  }
  throw new CoreError('E_ENVELOPE', 'Disclosure requires an active describe for this tool.')
}

function observeDisclosure(s: SessionImpl, history: ContextHistory) {
  const describes = new Map<string, number>()
  const pending = new Map<string, DescribeClaim>()
  const successes = new Set<string>()
  const receipts = new Map<string, Event>()
  for (const { event: row, origin } of history.rows.values()) {
    if (origin.incarnation !== history.incarnation) continue
    if (row.type === 'tool/result' && row.origin === 'tool:tool_describe') {
      const d = row.data as { isError: boolean; toolUseId: string; content: unknown; structured?: unknown }
      const claim = pending.get(d.toolUseId)
      const raw = claim && receipts.get(claim.effectId)
      const proof = raw?.data as { contentDigest: string; structuredDigest: string | null } | undefined
      if (
        claim &&
        raw &&
        receiverForDispatch(raw, history.rows.get(row.seq - 1)?.event) &&
        proof?.contentDigest === sha256Hex(canonicalJson(d.content)) &&
        proof.structuredDigest ===
          (d.structured === undefined ? null : sha256Hex(canonicalJson(d.structured))) &&
        d.isError === false &&
        row.sourceEventSeqs?.includes(claim.argsSeq)
      )
        successes.add(claim.effectId)
      continue
    }
    if (row.origin !== 'system' || row.trust !== 'trusted') continue
    if (row.type === 'request/header') {
      const diag = history.rows.get(row.seq - 1)?.event
      if (diag?.type === 'x/core/context-breakdown' && diag.trust === 'trusted' && diag.origin === 'system') {
        const auth = (diag.data as ContextBreakdownDiag).diagnostics?.find(
          (d) =>
            d.decision === 'auth-epoch' &&
            d.requestHash === (row.data as { derived_hash: string }).derived_hash,
        )
        if (auth && auth.reason !== history.authEpoch) {
          describes.clear()
          pending.clear()
          successes.clear()
        }
      }
    } else if (row.type === 'x/core/action-receipt') {
      const d = row.data as {
        effectId: string
        toolUseId: string
        ok: boolean
        receiver?: string
        contentDigest: string
        structuredDigest: string | null
      }
      const claim = pending.get(d.toolUseId)
      if (
        claim?.effectId === d.effectId &&
        d.receiver === 'registered-tool' &&
        d.ok === true &&
        row.sourceEventSeqs?.includes(claim.argsSeq)
      )
        receipts.set(d.effectId, row)
    } else if (row.type === EVENT) {
      const claim = row.data as DescribeClaim & { authEpoch: string; incarnation: string; definition: string }
      if (
        claim.authEpoch === history.authEpoch &&
        claim.incarnation === history.incarnation &&
        claim.definition === disclosureIdentity(s.turn?.snapshot.byName.get(claim.name)) &&
        claim.toolUseId &&
        claim.effectId
      )
        pending.set(claim.toolUseId, claim)
    } else if (row.type === 'effect/settled') {
      const d = row.data as { effectId: string; outcome: string }
      if (d.outcome === 'ok' && successes.delete(d.effectId)) {
        const claim = [...pending.values()].find((c) => c.effectId === d.effectId)
        const verifier = history.rows.get(row.seq + 1)?.event
        const signal = verifier?.data as { scope?: string; toolUseId?: string; verdict?: string } | undefined
        if (
          claim &&
          verifier?.origin === 'system' &&
          verifier.trust === 'trusted' &&
          verifier.type === 'verifier/signal' &&
          signal?.scope === 'tool' &&
          signal.toolUseId === claim.toolUseId &&
          signal.verdict === 'pass'
        ) {
          describes.set(claim.name, claim.argsSeq)
          pending.delete(claim.toolUseId)
        }
      }
    }
  }
  return { names: new Set(describes.keys()), describes }
}

/** Durable discovery survives compaction and reopen; current catalog membership still governs use. */
export async function restoreToolDisclosure(s: SessionImpl, snapshot?: ContextHistory): Promise<void> {
  if (usesLayeredAssembly(s)) {
    const history = snapshot ?? (await freezeContextHistory(s))
    loaded.set(sessionIdentity(s), history ? observeDisclosure(s, history) : { names: new Set() })
    return
  }
  const rows = await scanAll((query) => s.d.log.scan(query), { type: EVENT, lane: s.lane, toSeq: s.lastSeq })
  loaded.set(sessionIdentity(s), {
    names: new Set(
      rows.flatMap((row: Event) => {
        const name = (row.data as { name?: unknown }).name
        return row.origin === 'system' && row.trust === 'trusted' && typeof name === 'string' ? [name] : []
      }),
    ),
  })
}

/** Stage a layered disclosure. Only its matching successful describe result and settlement
 * make the schema eligible on the next request. Legacy sessions preserve eager loading. */
export async function discloseTool(
  s: SessionImpl,
  name: string,
  signal: AbortSignal,
  argsSeq?: number,
): Promise<void> {
  signal.throwIfAborted()
  const def = s.turn?.snapshot.byName.get(name)
  const history = usesLayeredAssembly(s) ? await freezeContextHistory(s) : undefined
  if (!def || !modelVisibleTool(def, callImageInput(s, history, argsSeq ?? 0)))
    throw new CoreError('E_ENVELOPE', 'Cannot disclose a tool outside the available turn catalog')
  if (loadedToolNames(s).has(name)) return
  if (usesLayeredAssembly(s)) {
    if (!history) throw new CoreError('E_ENVELOPE', 'Disclosure requires verified history.')
    const claim = describeClaim(s, history, name)
    if (!claim) return
    await s.d.log.append(
      [
        s.ev(
          EVENT,
          {
            ...claim,
            authEpoch: history.authEpoch,
            incarnation: history.incarnation,
            definition: disclosureIdentity(def),
          },
          { ignorable: true },
        ),
      ],
      {
        commitCheck: () => {
          history.check()
          signal.throwIfAborted()
          if (
            !s.state.pendingEffects.has(claim.effectId) ||
            disclosureIdentity(s.currentTools().resolve(name)) !== disclosureIdentity(def)
          )
            throw new CoreError('E_ENVELOPE', 'Describe or its target expired before disclosure.')
        },
      },
    )
    return
  }
  if (def.meta.deferLoading !== true) return
  await s.d.log.append([s.ev(EVENT, { name }, { ignorable: true })])
  const names = new Set(loadedToolNames(s))
  names.add(name)
  loaded.set(sessionIdentity(s), { names })
}

/**
 * A model call to a deferred tool it was never shown loads that tool, exactly as `tool_describe`
 * would, and returns the row to commit with the refusal. The model has already chosen the tool; the
 * schema it lacked is what makes its next call right, instead of a second guess at argument names.
 */
export function discloseRefusedCall(s: SessionImpl, name: string): EventInput[] {
  if (loadedToolNames(s).has(name)) return []
  const names = new Set(loadedToolNames(s))
  names.add(name)
  loaded.set(sessionIdentity(s), { names })
  return [s.ev(EVENT, { name }, { ignorable: true })]
}
