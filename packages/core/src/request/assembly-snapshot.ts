import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import type { AssemblyPlan, StaticPrefix } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex, utf8 } from '@agnes/core-common/request/hash'
import type { ModelRecord } from '@agnes/protocol'
import type { OpContext, SessionImpl } from '../step/session.js'
import { observationFreshness } from './context-freshness.js'
import type { ContextHistory } from './context-history.js'
import { layeredAssembly, usesLayeredAssembly } from './context-layers.js'
import type { Merged, PromptSection } from './contribute.js'
import type { DeriveOutput, RequestHeaderData } from './derive.js'
import { sanitize } from './envelope.js'
import { withHistoryCompanions } from './history-tools.js'
import { modelSchemaBytes } from './tool-schema.js'

/** The last observation in the same committed batch as its primary header.
 * Ignore standalone diagnostics, failed preparations, and the parent's epoch on fork. */
type PrefixState = { previous: StaticPrefix | null; changedAuthority: boolean }
const prefixHistory = new WeakMap<ContextHistory, Map<string, PrefixState>>()
function committedPrefix(history: ContextHistory, slot = 'primary') {
  const slots = prefixHistory.get(history) ?? new Map<string, PrefixState>()
  const cached = slots.get(slot)
  if (cached) return cached
  const state: { previous: StaticPrefix | null; changedAuthority: boolean } = {
    previous: null,
    changedAuthority: false,
  }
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
    if (auth.reason !== history.authEpoch) state.changedAuthority = true
    if ((value('request-slot') || 'primary') !== slot) continue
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
  slots.set(slot, state)
  prefixHistory.set(history, slots)
  return state
}

export function permissionSection(history: ContextHistory): PromptSection | undefined {
  if (!committedPrefix(history).changedAuthority) return
  return {
    id: 'core:context-permission',
    order: 167,
    source: 'core',
    delivery: 'live-note',
    text:
      'Context permissions changed. Recheck access to previously selected resources using the current tools. Permission revision ' +
      history.authEpoch +
      '.',
  }
}

export function planDisclosure(
  s: SessionImpl,
  ctx: OpContext,
  history: ContextHistory | undefined,
  merged: Merged,
  record: ModelRecord | undefined,
  catalogSections: readonly PromptSection[],
  memoryRevision: string | undefined,
  visibleSeqs: readonly number[],
) {
  if (!usesLayeredAssembly(s) || !history) return
  const defs = ctx.snapshot.byName
  const candidates = merged.tools.filter((name) => defs.has(name))
  const codeOnly = s.preset.disclosure === 'code'
  const admitted = codeOnly ? candidates.filter((name) => name === 'run_code') : candidates
  const freshness = observationFreshness(s.d.log, history, visibleSeqs, s.d.clock(), admitted)
  const loaded = withHistoryCompanions(s, ctx, history, admitted, record)
  const catalog = catalogSections.map((section) => ({ ...section, text: sanitize(section.text) }))
  const route = s.d.provider.describeRoute?.(ctx.model.route, ctx.model.model)
  const encoding = 'schema-epoch'
  const replayMode = record?.thinkingReplay ?? 'default'
  const { previous } = committedPrefix(history, ctx.model.slot)
  const plan = layeredAssembly.plan(
    Object.freeze({
      snapshotHash: ctx.snapshot.hash,
      lane: history.lane,
      viewIncarnation: history.incarnation,
      rendererPolicyHash: history.rendererPolicyHash,
      authEpoch: history.authEpoch,
      replayMode,
      capabilitiesHash: sha256Hex(canonicalJson([route, record?.input, replayMode, encoding])),
      route: ctx.model.route,
      model: ctx.model.model,
      systemBytes: utf8(
        merged.sections
          .filter((x) => x.delivery !== 'live-note')
          .map((x) => x.text)
          .join('\n\n'),
      ),
      catalogBytes: utf8(catalog.length ? canonicalJson(catalog) : ''),
      schemas: Object.fromEntries(admitted.map((name) => [name, modelSchemaBytes(defs.get(name)!)])),
      admittedNames: Object.freeze(admitted),
      eagerNames: admitted.filter((name) => defs.get(name)!.meta.deferLoading !== true),
      loadedNames: admitted.filter((name) => loaded.has(name)),
      previous,
      visible: Object.freeze({
        lane: history.lane,
        visibleSeqs: Object.freeze([...visibleSeqs]),
        replaceGeneration: s.d.surface.replaceGeneration,
        notes: [
          ...(freshness.note.text ? [freshness.surface] : []),
          ...merged.sections
            .filter((x) => x.delivery === 'live-note')
            .map((x) => ({
              id: x.id,
              sourceSeq: ctx.state!.meta.triggerSeq,
              revision:
                x.id === 'core:context-permission'
                  ? history.authEpoch
                  : x.id === 'memory:index' && memoryRevision
                    ? memoryRevision
                    : sha256Hex(x.text),
            })),
        ],
      }),
    }),
  )
  const deferred = candidates.filter((name) => defs.get(name)!.meta.deferLoading === true)
  const helpers = codeOnly
    ? candidates.filter(
        (name) => name !== 'run_code' && (defs.get(name)!.meta.deferLoading !== true || loaded.has(name)),
      )
    : []
  return { history, plan, previous, catalog, encoding, deferred, helpers, freshness: freshness.note }
}

type Observation = {
  history?: ContextHistory
  plan: AssemblyPlan
  previous: StaticPrefix | null
  catalog: readonly PromptSection[]
  encoding: string
  helpers?: readonly string[]
  deferred: readonly string[]
}
const observations = new WeakMap<object, Observation>()
export function attachAssembly<T extends object>(out: T, observation?: Observation) {
  if (observation) observations.set(out, observation)
  return out
}
export function admittedAssembly(initial: object, admitted: DeriveOutput) {
  const observation = observations.get(initial)
  if (!observation) return
  const { plan, previous } = observation
  const offeredSchemaHash = admitted.header.tool_schema_hash
  const schemaEpoch =
    (previous?.schemaEpoch ?? 0) +
    Number(previous?.authEpoch !== plan.prefix.authEpoch || previous.offeredSchemaHash !== offeredSchemaHash)
  attachAssembly(admitted, {
    ...observation,
    plan: {
      ...plan,
      offered: admitted.request.tools.map((tool) => tool.name),
      prefix: {
        ...plan.prefix,
        systemHash: admitted.header.prompt_prefix_hash,
        offeredSchemaHash,
        schemaEpoch,
      },
    },
  })
}
export function assemblyObservation(out: DeriveOutput) {
  return observations.get(out)
}
