import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import type { AssemblyPlan, StaticPrefix } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex, utf8 } from '@agnes/core-common/request/hash'
import type { ModelRecord } from '@agnes/protocol'
import { loadedToolNames } from '../execution/turn/tool-disclosure.js'
import type { OpContext, SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { layeredAssembly, usesLayeredAssembly } from './context-layers.js'
import type { Merged } from './contribute.js'
import type { DeriveOutput, RequestHeaderData } from './derive.js'
import { modelToolSchema } from './tool-schema.js'

/** The last observation in the same committed batch as its primary header.
 * Ignore standalone diagnostics, failed preparations, and the parent's epoch on fork. */
function committedPrefix(history: ContextHistory): StaticPrefix | null {
  const state: { previous: StaticPrefix | null } = { previous: null }
  for (const { event, origin } of history.rows.values()) {
    if (
      origin.incarnation !== history.incarnation ||
      event.type !== 'request/header' ||
      event.origin !== 'system' ||
      event.trust !== 'trusted'
    )
      continue
    const row = history.rows.get(event.seq - 1)?.event
    if (row?.type !== 'x/core/context-breakdown' || row.origin !== 'system' || row.trust !== 'trusted')
      continue
    const header = event.data as RequestHeaderData
    const diag = (row.data as ContextBreakdownDiag).diagnostics
    const auth = diag?.find((d) => d.decision === 'auth-epoch' && d.requestHash === header.derived_hash)
    if (!auth || !/^[a-f0-9]{64}$/.test(auth.reason)) continue
    const value = (key: string) => diag?.find((d) => d.decision === key)?.reason ?? ''
    const { previous } = state
    const same: boolean =
      previous?.authEpoch === auth.reason && previous?.offeredSchemaHash === header.tool_schema_hash
    state.previous = {
      schemaEpoch: (previous?.schemaEpoch ?? 0) + Number(!same),
      authEpoch: auth.reason,
      offeredSchemaHash: header.tool_schema_hash,
      systemHash: header.prompt_prefix_hash,
      adapterCapabilitiesHash: value('adapter-capabilities'),
      catalogHash: value('catalog-hash'),
      route: value('route'),
      model: header.model,
    }
  }
  return state.previous
}

export function planDisclosure(
  s: SessionImpl,
  ctx: OpContext,
  history: ContextHistory | undefined,
  merged: Merged,
  record: ModelRecord | undefined,
  visibleSeqs: readonly number[],
) {
  if (!usesLayeredAssembly(s) || !history) return
  const defs = ctx.snapshot.byName
  const admitted = merged.tools.filter((name) => defs.has(name))
  const loaded = loadedToolNames(s)
  const catalog = merged.sections.find((section) => section.id === 'core:deferred-tools')?.text ?? ''
  const route = s.d.provider.describeRoute?.(ctx.model.route, ctx.model.model)
  const replayMode = record?.thinkingReplay ?? 'default'
  const previous = committedPrefix(history)
  const plan = layeredAssembly.plan({
    snapshotHash: ctx.snapshot.hash,
    lane: history.lane,
    viewIncarnation: history.incarnation,
    rendererPolicyHash: history.rendererPolicyHash,
    authEpoch: history.authEpoch,
    replayMode,
    capabilitiesHash: sha256Hex(canonicalJson([route, record?.input, replayMode, 'schema-epoch'])),
    route: ctx.model.route,
    model: ctx.model.model,
    systemBytes: utf8(
      merged.sections
        .filter((x) => x.delivery !== 'live-note')
        .map((x) => x.text)
        .join('\n\n'),
    ),
    catalogBytes: utf8(catalog),
    schemas: Object.fromEntries(
      admitted.map((name) => [name, utf8(canonicalJson(modelToolSchema(defs.get(name)!)).normalize('NFC'))]),
    ),
    admittedNames: admitted,
    eagerNames: admitted.filter((name) => defs.get(name)!.meta.deferLoading !== true),
    loadedNames: admitted.filter((name) => loaded.has(name)),
    previous,
    visible: {
      lane: history.lane,
      visibleSeqs,
      replaceGeneration: s.d.surface.replaceGeneration,
      notes: merged.sections
        .filter((x) => x.delivery === 'live-note')
        .map((x) => ({
          id: x.id,
          sourceSeq: ctx.state!.meta.triggerSeq,
          revision: sha256Hex(x.text),
        })),
    },
  })
  return { plan, previous, catalog }
}

type Observation = { plan: AssemblyPlan; previous: StaticPrefix | null; catalog: string }
const observations = new WeakMap<object, Observation>()
export function attachAssembly<T extends object>(out: T, observation?: Observation) {
  if (observation) observations.set(out, observation)
  return out
}
export function admittedAssembly(initial: object, admitted: DeriveOutput) {
  attachAssembly(admitted, observations.get(initial))
}
export function assemblyObservation(out: DeriveOutput) {
  return observations.get(out)
}
