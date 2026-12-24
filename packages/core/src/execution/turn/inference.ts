import { guardRecapMessage, recapTurnScope } from '../../child/recap-validator.js'
import { selectRequestTools } from './request-tools.js'
import { rememberToolStep } from './tool-planning.js'

export { discloseTools } from './request-tools.js'

import {
  admittedAssembly,
  attachAssembly,
  permissionSection,
  planDisclosure,
} from '../../request/assembly-snapshot.js'
import { attachmentSurface } from '../../request/attachment-surface.js'
import { type ContextHistory, freezeContextHistory } from '../../request/context-history.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import { bindPreparedWire, rememberHistory } from '../../request/context-send.js'
import { watchPrefix } from '../../request/prefix-commit.js'
import { finishAborted } from '../../step/control.js'
import { CLOSED_BOOK_HIDDEN_TOOLS } from '../../step/eval-closed-book.js'
import { PublishedStreams } from '../../step/preview.js'
import { closeStoppedAdmission, TurnAdmissionStopped, turnTimeLimit } from '../../step/time-limit.js'
import { toolFilterRule } from '../../step/tool-filter.js'
import { estimateTokens } from '../model-tokens.js'
import { observePrefixAttempts, recordRequestComposition } from '../request-composition.js'
import {
  actionAnswer,
  actionBinding,
  bindAction,
  prepareAction,
  publicationCheck,
} from './action-evidence.js'
import { currentPlanNote } from './plan.js'
import { freezeRequestMedia, freezeRequestModel } from './request-freeze.js'
import { bindCallRows } from './request-offer.js'
import { requestEvidenceRevision } from './tool-gate-contract.js'

export { estimateTokens } from '../model-tokens.js'
export { mediaLedgerForHeader } from './request-freeze.js'

import {
  fitImplicitOutput,
  primaryReservationInput,
  rememberOutputLimit,
  requestedOutputLimit,
  reservePrimaryInput,
  wireInputUpperBound,
} from './implicit-output.js'

export { wireInputUpperBound } from './implicit-output.js'

import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import { isNestedCall, type SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { BudgetState } from '@agnes/core-ledger/reduce/shapes'
import type { InferenceEvent, ModelRecord, RequestBody as WireBody } from '@agnes/protocol'
import { childReceiptNarrative } from '../../child/receipts.js'
import {
  bindPrimaryPermit,
  releaseTreeReservation,
  treeBudgetApplies,
  treePermitOf,
} from '../../child/runtime-budget.js'
import type { RuntimePromptPreload } from '../../kernel.js'
import { measuredPrimaryCount } from '../../loop/background-primary-wire.js'
import { beforeLoopModelRequest, loopEventContext } from '../../loop/events.js'
import { loopRequestHistory, loopTailNote, withLoopSampling } from '../../loop/request-options.js'
import type { Contribution, Merged } from '../../request/contribute.js'
import { mergeContributions } from '../../request/contribute.js'
import { deferredToolsSection, layeredDeferredTools } from '../../request/deferred-tools.js'
import {
  type DeriveInput,
  type DeriveOutput,
  deriveModelRequest,
  HOOK_CONTEXT_PREFIX,
  remintRequestWithMaxTokens,
  requestMemoryRevision,
  SKILL_LOADED_PREFIX,
} from '../../request/derive.js'
import { durableContextSections } from '../../request/durable-context.js'
import {
  type ExperienceStamp,
  experienceStamp,
  messageText,
  withExperienceRows,
} from '../../request/experience.js'
import { experienceForRequest } from '../../request/experience-room.js'
import { historyLocationNote } from '../../request/history-locations.js'
import { dateEntry, runEntry } from '../../request/minimal-harness.js'
import { fitsPrimaryBounds, inputBound, primaryOutputLimit } from '../../request/model-limits.js'
import { promptLanguage } from '../../request/note-language.js'
import { primaryRecount, verifyProjectedPrimary } from '../../request/projected-primary.js'
import { toProviderRequest } from '../../request/to-provider.js'
import { attemptProviderCount, countCalibration, type ProviderCountAttempt } from '../../step/calibrate.js'
import { isChildSession } from '../../step/child-session.js'
import { modelVisibleTool, resolvedModelRecord, toolsForModel } from '../../step/model-tools.js'
import { runSlot } from '../../step/reentry.js'
import type { OpContext, SessionImpl, StepOutcome, TurnMemory } from '../../step/session.js'
import { restoreToolArgumentRecovery } from '../../step/tool-argument-recovery.js'
import { hasClarificationCallback, isUnattended } from '../../step/turn-restore.js'
import { ModelExecution } from '../model-execution.js'
import {
  beforePrimaryStep,
  builtinBudgetPreflight,
  checkStrictPrimarySend,
  contextBudgetError,
  contextWindowFor,
} from './gate.js'
import { appendHookData } from './hook-data-note.js'
import { hostImageMeasurement, measureImageInput, wireImageCount } from './image-input-bound.js'
import {
  admittedInputTokens,
  commitInferenceDispatch,
  preparedWireOverCap,
  primaryHoldInput,
  releaseTreeReservationOnError,
  settleCountDeny,
} from './inference-admission.js'
import { settleInferenceFailure } from './inference-failure.js'
import { planModelToolCalls } from './inference-tools.js'
import { surfaceProducers } from './message-producers.js'
import { appendContinuation, continuationThinking } from './output-limit.js'
import { progressCheckNote } from './progress-check.js'
import { summaryBridgeRows } from './summary-bridge.js'
import { bindToolAvailability, disclosureRestriction, prepareToolAvailability } from './tool-availability.js'
import { restoreToolDisclosure } from './tool-disclosure.js'
import { toolImageLabelRows } from './tool-image-labels.js'
import { turnLimitRule, turnLimitSection, turnTimeNote } from './turn-limits.js'
import { unattendedNote } from './unattended-policy.js'
import { closingRequest, prepareClosingRequest, settleClosing } from './wrap-up.js'

export { unattendedNote } from './unattended-policy.js'

const CHUNK_FLUSH = 512
// A provider can pause between two otherwise valid stream events (approval is the real example),
// so size-only batching would hold a short answer forever. The timer is a latency bound, not a
// second terminal condition: the first visible delta flushes immediately, and later deltas get the
// same small batching window while the stream remains active.
const CHUNK_FLUSH_MS = 100
// Streamed text is never written to the ledger. What is written is a start marker, a running count
// at most this often, and the text once if the stream is cut short while this process is alive.
const OUTPUT_PROGRESS_MS = 5_000

/**
 * Only Core reads the accepted prompt body. Extensions receive the deliberately reduced SurfaceNode view.
 * Read from the ledger row, not the surface: compaction may mask the trigger mid-turn, but the
 * turn's Host-selected Skill preload remains memoized and its note may be restored.
 */
async function currentPromptText(s: SessionImpl, triggerSeq: number): Promise<string> {
  const [row] = await s.d.log.scan({
    fromSeq: triggerSeq,
    toSeq: triggerSeq,
    type: 'user/message',
    lane: s.lane,
    limit: 1,
  })
  return row?.type === 'user/message' ? messageText((row.data as { content?: unknown }).content) : ''
}

/** Each turn's prompt language, read once from the trigger row; null when it cannot be told. */
const turnLanguages = new WeakMap<TurnMemory, string | null>()

/**
 * The language Core notes name for this turn: the language of the user's prompt, so a note says
 * "The user writes in English" rather than leaving the model to work out who "the user" is. Read
 * from the ledger row like the preload, so a recovered turn names the same language.
 */
export async function turnLanguage(
  s: SessionImpl,
  t: TurnMemory,
  triggerSeq: number,
): Promise<string | undefined> {
  let language = turnLanguages.get(t)
  if (language === undefined) {
    language = promptLanguage(await currentPromptText(s, triggerSeq)) ?? null
    turnLanguages.set(t, language)
  }
  return language ?? undefined
}

async function preloadRuntimeSection(
  s: SessionImpl,
  triggerSeq: number,
): Promise<RuntimePromptPreload | undefined> {
  const preloader = s.currentRuntimePromptPreloader()
  if (!preloader) return undefined
  const prompt = await currentPromptText(s, triggerSeq)
  if (!prompt) return undefined
  try {
    return await preloader({ sessionKey: s.key, prompt })
  } catch (error) {
    s.d.logger.warn('runtime prompt preload failed', {
      sessionKey: s.key,
      message: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

const pendingPreloads = new WeakMap<TurnMemory, Promise<RuntimePromptPreload | undefined>>()

export async function ensureRuntimePreload(s: SessionImpl, triggerSeq: number) {
  const turn = s.turn!
  if (turn.preload !== undefined) return turn.preload
  let load = pendingPreloads.get(turn)
  if (!load) {
    load = preloadRuntimeSection(s, triggerSeq)
    pendingPreloads.set(turn, load)
  }
  try {
    turn.preload = structuredClone(await load) ?? null
    return turn.preload
  } finally {
    if (pendingPreloads.get(turn) === load) pendingPreloads.delete(turn)
  }
}

// A foreground checkpoint can prepare the next primary's hooks before any compaction reads them.
const preparedHookPrefixes = new WeakSet<NonNullable<TurnMemory['prefix']>>()

export async function preparePrimaryHookContext(s: SessionImpl, ctx: OpContext, history?: ContextHistory) {
  const turn = s.turn!
  const prefix = await assembleRequestPrefix(s, ctx, ctx.state!.meta.triggerSeq, history, 'prepare')
  preparedHookPrefixes.add(turn.prefix!)
  return prefix.untrustedContext
}

async function promptMemory(s: SessionImpl, turn: TurnMemory, turnNumber: number, readOnly: boolean) {
  const provider = s.d.memory
  if (!provider) return
  const prepared = turn.memoryPrompt
  if (readOnly) {
    if (prepared?.provider !== provider)
      throw new CoreError('E_BUDGET', 'memory context needs a matching foreground assembly')
    return prepared.value
  }
  const value = await provider.snapshot(turnNumber)
  let diagnosedRevision = prepared?.provider === provider ? prepared.diagnosedRevision : undefined
  if (value) {
    if (!(await s.d.log.scan({ type: 'x/core/memory-private', limit: 1 })).length)
      await s.d.log.append([s.ev('x/core/memory-private', { files: 1 }, { ignorable: true })])
    if (value.externalChanges?.length && value.revision !== diagnosedRevision) {
      await s.diag('memory-external-change', { paths: [...value.externalChanges] })
      diagnosedRevision = value.revision
    }
  }
  turn.memoryPrompt = { provider, value, ...(diagnosedRevision === undefined ? {} : { diagnosedRevision }) }
  return value
}

/** Shared prompt assembly for a primary request and a cold compaction before its first send. */
export async function assembleRequestPrefix(
  s: SessionImpl,
  ctx: OpContext,
  triggerSeq: number,
  history?: ContextHistory,
  mode: 'request' | 'prepare' | 'projection' = 'request',
  durableSections?: Merged['sections'],
): Promise<{
  merged: Merged
  catalogSections: Merged['sections']
  disclosed: DeriveInput['disclosed']
  additionalContext: string
  untrustedContext: string
  preloaded: RuntimePromptPreload | null
  memoryRevision?: string
}> {
  const t = s.turn
  if (!t) throw new CoreError('E_RELATION', 'request prefix outside an active turn')
  const contribs: Contribution[] = [
    { op: 'core', tools: [...ctx.disclosed] },
    ...s.d.operations
      .filter((o) => o.contribute)
      .map((o) => ({ op: o.name, ...(o.contribute as NonNullable<typeof o.contribute>)(ctx) })),
  ]
  const layered = usesLayeredAssembly(s)
  const imageAllowed = layered && s.computerUseAllowed(ctx.model)
  const catalog = layered
    ? ctx.snapshot.defs.filter(
        (tool) =>
          modelVisibleTool(tool, imageAllowed) &&
          !toolFilterRule(s.toolFilter, tool.name) &&
          !disclosureRestriction(s, tool, true),
      )
    : ctx.snapshot.defs
  const permission = layered && history && permissionSection(history)
  if (permission) contribs.push({ op: 'core:context-permission', promptSections: [permission] })
  const legacy = layered ? undefined : deferredToolsSection(catalog)
  const catalogSections = legacy ? [legacy] : layered ? layeredDeferredTools(catalog) : []
  if (catalogSections.length) contribs.push({ op: 'core:deferred-tools', promptSections: catalogSections })
  const memory = await promptMemory(s, t, ctx.state?.meta.turn ?? 0, mode === 'projection')
  if (memory) {
    contribs.push({
      op: 'memory',
      promptSections: [
        { id: 'memory:index', order: 131, source: 'memory', text: memory.content, delivery: 'live-note' },
      ],
    })
  }
  const language = await turnLanguage(s, t, triggerSeq)
  contribs.push({
    op: 'core:durable-context',
    promptSections: durableSections ?? (await durableContextSections(s, language, ctx.disclosed)),
  })
  const receipts = await childReceiptNarrative(s, language)
  if (receipts)
    contribs.push({
      op: 'child-receipts',
      promptSections: [
        { id: 'core:child-receipts', order: 112, source: 'core', text: receipts, delivery: 'live-note' },
      ],
    })
  // A live note rather than a stable section: it changes with each turn's trigger, so the system
  // prompt stays cacheable and an attended turn after it clears the note instead of rebuilding.
  // A bench preset whose own prompt states the unattended rules drops this note (`eval_tweaks`).
  if (isUnattended(t) && !s.preset.tools.evalTweaks.includes('no-unattended-note'))
    contribs.push({
      op: 'core:unattended',
      promptSections: [
        {
          id: 'core:unattended-run',
          order: 116,
          source: 'core',
          text: unattendedNote(language, hasClarificationCallback(t)),
          delivery: 'live-note',
        },
      ],
    })
  // Limits the turn runs under (time, steps, a prompt's credit cap), and how much of the nearest is
  // used: a live note for the same reason as above, re-sent only when it crosses a threshold.
  const limits = turnLimitSection(s, t, language)
  if (limits) contribs.push({ op: 'core:turn-limits', promptSections: [limits] })
  const merged = mergeContributions(contribs, t.snapshot)
  if (mode === 'request')
    for (const conflict of merged.conflicts) await s.diag('contribute-conflict', conflict)
  const preloaded = await ensureRuntimePreload(s, triggerSeq)
  const catalogNames = new Set(catalog.map((tool) => tool.name))
  const permitted = new Set(layered ? ctx.disclosed.filter((name) => catalogNames.has(name)) : ctx.disclosed)
  merged.tools = merged.tools.filter((name) => permitted.has(name))
  // Bench build (`closed-book`): the web tools are not offered, whatever disclosed them.
  if (s.preset.tools.evalTweaks.includes('closed-book'))
    merged.tools = merged.tools.filter((name) => !CLOSED_BOOK_HIDDEN_TOOLS.has(name))
  // Cache ordinary context hooks for identical assembly inputs; opted-in contributors refresh. Current-prompt
  // matching and the selected Skill body remain Host-private until their note lands.
  const prefixKey = canonicalJson([
    ctx.model.route,
    ctx.model.model,
    s.preset.name,
    s.preset.disclosure,
    t.snapshot.hash,
    ...(history
      ? [history.incarnation, history.lane, history.rendererPolicyHash, history.authEpoch, t.nonce]
      : []),
    sha256Hex(canonicalJson(merged.sections)),
  ])
  const hooks = s.hooks
  const hookContext =
    t.prefix?.key === prefixKey && t.prefix.hooks === hooks
      ? hooks.refreshContext && !preparedHookPrefixes.delete(t.prefix)
        ? await hooks.refreshContext(merged.sections)
        : structuredClone({
            sections: t.prefix.sections,
            additionalContext: t.prefix.additionalContext,
            untrustedContext: t.prefix.untrustedContext,
          })
      : await hooks.context(merged.sections)
  t.prefix = { key: prefixKey, hooks, ...structuredClone(hookContext) }
  merged.sections = hookContext.sections
  if (
    !s.computerUseAllowed({ route: ctx.model.route, model: ctx.model.model }) &&
    t.snapshot.byName.has('computer_use')
  )
    merged.sections.push({
      id: 'core:computer-use-model',
      order: 111,
      source: 'core',
      text: 'Computer Use is configured but is not offered to this model: its capability record does not include image input. For desktop-control requests, explain that the user needs to select a model that supports images. This model restriction does not mean that the desktop driver is missing or broken.',
    })
  // Direct tools can have narrower usage guidance than the shared turn registry.
  const definitions = ctx.preset.model.promptSections?.includes('tools-direct') ? ctx.snapshot : t.snapshot
  const disclosed = merged.tools.flatMap((name) => {
    const def = definitions.byName.get(name)
    return def ? [def] : []
  })
  return {
    merged,
    catalogSections,
    disclosed,
    additionalContext: hookContext.additionalContext,
    untrustedContext: hookContext.untrustedContext,
    preloaded,
    ...(memory ? { memoryRevision: memory.revision } : {}),
  }
}

/**
 * The route a slot names, and the model id that route is asked to run. They are two different
 * values: a route names an endpoint the assembly declared, a model id names what that endpoint
 * runs. Collapsing them — asking for a model whose id is the route's own name — makes a route
 * table that can never reach `gpt-4.1` or `anthropic/claude-3.5`, because a declared route name is
 * constrained to `^[a-z0-9][a-z0-9-]{0,63}$` and neither `.` nor `/` is in it.
 *
 * Precedence: the preset's pinned id for the slot, then the sealed registry the provider publishes
 * — its record for that route, preferring the one declared for this slot — and only then the route
 * name itself, which is the right answer for a route carrying one model of the same name and is the
 * only answer available from a provider that publishes no models at all.
 */
export function resolveModel(s: SessionImpl, slot: string): { route: string; model: string } {
  if (
    slot === 'compaction' &&
    s.preset.model.route.compaction === undefined &&
    s.preset.model.id.compaction === undefined
  )
    return resolveModel(s, 'primary')
  const route = s.preset.model.route[slot] ?? 'default'
  const pinned = s.preset.model.id[slot]
  if (pinned) return { route, model: pinned }
  // A provider is free to publish nothing; a registry that throws must not take the turn with it.
  let records: ModelRecord[] = []
  try {
    records = s.d.provider.models().filter((m) => m.route === route)
  } catch {
    records = []
  }
  const id = (records.find((m) => m.slot === slot) ?? records[0])?.id
  return { route, model: id ?? route }
}

/**
 * The tool uses the conversation already contains, each attributed to the assistant message that
 * asked for it. Read from the ledger rather than from folded state, because the fold keeps a call's
 * name but not its arguments, and it is the arguments the model has to see beside its own request.
 */
export async function surfaceToolCalls(
  s: SessionImpl,
  surface = s.surface(),
  through = s.lastSeq,
): Promise<NonNullable<DeriveInput['toolCalls']>> {
  const onSurface = surface.filter((n) => n.kind === 'assistant').map((n) => n.seq)
  const first = onSurface[0]
  if (first === undefined) return []
  const visible = new Set(onSurface)
  // Ownership is read off the ledger, not off the surface. A call belongs to the assistant message
  // written in the same settlement transaction, and that is a fact about the rows; inferring it as
  // "the newest *surviving* assistant before this row" re-attributes a call to the previous
  // survivor the moment a summary masks a message in the middle. That is exactly the mis-attachment
  // the derive side drops calls to avoid, so it is settled here rather than left to hold by luck.
  const rows = await scanAll((q) => s.d.log.scan(q), {
    fromSeq: first,
    toSeq: through,
    type: ['assistant/message', 'tool/call'],
    lane: s.lane,
  })
  const out: Array<{
    assistantSeq: Seq
    toolUseId: string
    name: string
    args: unknown
    ordinal: number
  }> = []
  // One ascending pass: the owner of a call is the newest assistant message before it.
  let owner: Seq | undefined
  for (const row of rows) {
    if (row.type === 'assistant/message') {
      owner = row.seq
      continue
    }
    // A call whose own assistant message is no longer on the surface has no landing site: it is
    // dropped with the message rather than moved onto one that did not ask for it.
    if (owner === undefined || !visible.has(owner)) continue
    // A nested call (a tool's own `ctx.tools.invoke`) was never asked for by the model.
    if (isNestedCall(row.data)) continue
    const d = row.data as { toolUseId?: unknown; name?: unknown; args?: unknown; ordinal?: unknown }
    out.push({
      assistantSeq: owner,
      toolUseId: String(d.toolUseId),
      name: String(d.name),
      args: d.args,
      // The turn-wide ordinal the id was minted from, carried rather than recomputed downstream:
      // an array index disagrees with it the moment one turn has two assistant messages with calls.
      ordinal: Number(d.ordinal ?? 0),
    })
  }
  return out
}

/**
 * What the ledger says about the history a request renders, beyond the rows themselves: which
 * assistant message asked for each tool use, and which model produced each signed message.
 */
async function historyFacts(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
): Promise<Pick<DeriveInput, 'toolCalls' | 'producers'>> {
  return { toolCalls: await surfaceToolCalls(s), producers: await surfaceProducers(s, surface) }
}

/** The options of the primary turn's own request, told apart from a loop's by identity. */
const PRIMARY: import('@agnes/extension-api').LoopRequestOptions = Object.freeze({})

export type PreparedInferenceRequest = DeriveOutput & { stamp: ExperienceStamp | undefined }

export async function prepareInferenceRequest(
  s: SessionImpl,
  options: import('@agnes/extension-api').LoopRequestOptions = PRIMARY,
): Promise<PreparedInferenceRequest | StepOutcome> {
  const op = s.op()
  const t = s.turn
  if (!op || !t) throw new CoreError('E_RELATION', 'Request preparation requires an accepted input')
  if (usesLayeredAssembly(s)) watchPrefix(s)
  const history = await freezeContextHistory(s)
  const tailNote = loopTailNote(options)
  await restoreToolDisclosure(s, history)
  await restoreToolArgumentRecovery(s)
  const attempt = op.phase.kind === 'inference' ? op.phase.gen.attempt : 0
  const step = op.step + 1
  const slot = options.slot ?? 'primary'
  const thinking = await continuationThinking(s, op, slot)
  const target = resolveModel(s, slot)
  const model = { slot, ...target, ...(thinking === undefined ? {} : { thinking }) }
  const { inlineImageModel, modelInput, computerUseAllowed, contract } = freezeRequestModel(s, target)
  if (t.hardBudgetCap !== undefined && inlineImageModel?.pricingUnknown) {
    await s.endTurn('budget', {
      error: { code: 'E_BUDGET', message: 'A hard budget requires known pricing for the selected model.' },
    })
    return { phase: 'terminal', reason: 'budget' }
  }
  const { snapshot, disclosed: coreTools } = selectRequestTools(s, computerUseAllowed, options.tools)
  const ctx: OpContext = {
    session: s,
    preset: s.preset,
    state: op,
    snapshot,
    signal: s.ac.signal,
    disclosed: coreTools,
    model: { ...model },
  }
  // Before the request this turn is about to send is assembled — the model and the disclosed tool
  // list it reads off `ctx` are already resolved, so an Operation here sees exactly what is about to
  // go out rather than having to recompute either one itself.
  await runSlot(s, 'before-inference', ctx)
  const {
    merged,
    catalogSections,
    disclosed,
    additionalContext,
    untrustedContext,
    preloaded,
    memoryRevision,
  } = await assembleRequestPrefix(s, ctx, op.meta.triggerSeq, history)
  const identity = s.d.log.contextIdentity
  // A loop's own message list is not the ledger surface, so a row written for it would never be read.
  // With a context-history cut the note stays in the request batch instead.
  if (!options.messages && !history) await appendHookData(s, untrustedContext)
  const { surface, imageIndices, requiredImageSeqs, omittedThrough } = await attachmentSurface(
    s,
    loopRequestHistory(s, merged, options),
    { model: inlineImageModel, history: options.messages === undefined ? 'ledger' : 'explicit' },
  )
  const assembly = planDisclosure(
    s,
    ctx,
    history,
    merged,
    inlineImageModel,
    catalogSections,
    memoryRevision,
    surface.map((node) => node.seq),
  )
  const offeredDefs = assembly
    ? assembly.plan.offered.map((name) => ctx.snapshot.byName.get(name)!)
    : disclosed
  const mediaRuntime = s.d.requestMedia
  const frozen = mediaRuntime
    ? await freezeRequestMedia(
        s,
        mediaRuntime,
        op,
        t,
        step,
        attempt,
        surface,
        modelInput,
        inlineImageModel,
        requiredImageSeqs,
      )
    : { requestMedia: undefined, auxiliaryVision: undefined }
  if ('phase' in frozen) return frozen
  const { requestMedia, auxiliaryVision } = frozen
  await s.ensureEnvelopeEpochs()
  // Measured now, as late as assembly allows, so the figure is as fresh as the request.
  const language = await turnLanguage(s, t, op.meta.triggerSeq)
  // Bench build: fh-lean drops the per-request time; it is never written, so it breaks the cached
  // prefix every request. The threshold notices still tell the model how much time is left.
  // `minimal-harness` states the limit once, on the run line of its context message.
  const minimalHarness = s.preset.tools.evalTweaks.includes('minimal-harness')
  const timeLimit = turnTimeLimit(t)
  // `minimal-harness-limits`: the limits and how far along they are, as a rule under `run`.
  const limitsRule =
    minimalHarness && s.preset.tools.evalTweaks.includes('minimal-harness-limits')
      ? turnLimitRule(s, t)
      : undefined
  const turnTime =
    minimalHarness || s.preset.tools.evalTweaks.includes('no-turn-time-note')
      ? undefined
      : turnTimeNote(s, t, language)
  const progressCheck = await progressCheckNote(s, t, op, language)
  // A loop that brings its own message list (`options.messages`) gets no task experience: that list
  // is not the surface, so the frozen-snapshot check could never see a note it had sent.
  const stamp = options.messages || isChildSession(s) ? undefined : experienceStamp(s)
  const experience = stamp ? await experienceForRequest(s, surface, options === PRIMARY, stamp) : []
  if (!Array.isArray(experience)) return experience
  const planNote = currentPlanNote(s)
  const location =
    assembly && slot === 'primary' && !options.messages
      ? await historyLocationNote(
          s,
          history,
          surface,
          op.meta.triggerSeq,
          assembly.plan.offered,
          assembly.deferred,
          inlineImageModel,
        )
      : undefined
  const input: DeriveInput = {
    history,
    ...(history && !options.messages ? { hookData: untrustedContext } : {}),
    ...(memoryRevision === undefined ? {} : { memoryRevision }),
    ...(s.d.systemPrompt ? { systemPrompt: s.d.systemPrompt } : {}),
    kind: 'turn',
    ...(minimalHarness
      ? {
          minimalHarness: true,
          // What Core itself states: the model, the date and how the turn runs. A session another
          // agent started has no user to ask, so it runs unattended.
          harnessEntries: [
            { name: 'model', text: resolveModel(s, 'primary').model },
            dateEntry(s.d.clock()),
            runEntry({
              unattended: isChildSession(s) || isUnattended(t),
              ...(timeLimit ? { timeLimitMs: timeLimit.timeLimitMs } : {}),
              ...(limitsRule === undefined ? {} : { limits: limitsRule }),
            }),
          ],
        }
      : {}),
    inlineImages: {
      model: inlineImageModel,
      persistOmissions: options.messages === undefined,
      fitOptionalToolImages: attempt === 0,
      selectedImageIndices: imageIndices,
      ...(requiredImageSeqs ? { requiredImageSeqs } : {}),
      canRead: Boolean(s.d.requestMedia && offeredDefs.some((tool) => tool.name === 'read')),
    },
    merged,
    surface,
    disclosed: offeredDefs,
    ...(await historyFacts(s, surface)),
    model,
    contract,
    nonce: t.nonce,
    envelopeNonceFor: (nodeSeq) => s.envelopeNonceFor(nodeSeq),
    envelopeCache: s.envelopeCache,
    notes: [
      ...(assembly ? [assembly.freshness] : []),
      { prefix: HOOK_CONTEXT_PREFIX, text: additionalContext, dedup: { kind: 'latest' } },
      ...(progressCheck ? [progressCheck] : []),
      ...(turnTime ? [turnTime] : []),
      ...(preloaded
        ? [
            {
              prefix: SKILL_LOADED_PREFIX,
              text: `${preloaded.key}\n${preloaded.note}`,
              dedup: { kind: 'present' as const, key: preloaded.key },
            },
          ]
        : []),
      ...experience,
    ],
    ...(requestMedia ? { media: requestMedia, mediaSessionKey: s.key } : {}),
    ...(auxiliaryVision ? { auxiliaryVision } : {}),
    requestNotes: [...(planNote ? [planNote] : []), ...(location ? [location] : [])],
    ...(tailNote ? { tailNote } : {}),
  }
  let out = deriveModelRequest(input, options.messages ? undefined : ctx)
  out = withExperienceRows(s, out)
  if (omittedThrough)
    out.header.attachmentImagesOmittedThrough = Math.max(
      out.header.attachmentImagesOmittedThrough ?? 0,
      omittedThrough,
    )
  const outputLimit =
    identity && identity.metadata.contextPipeline.summary !== 'legacy'
      ? primaryOutputLimit(s.preset.model.maxTokens, inlineImageModel)
      : s.preset.model.maxTokens
  if (slot === 'primary' && outputLimit !== undefined) {
    const { request, derivedHash } = remintRequestWithMaxTokens(out.request, out.media, outputLimit)
    out = { ...out, request, header: { ...out.header, derived_hash: derivedHash } }
  }
  const sampled = withLoopSampling(out, options)
  out = await beforeLoopModelRequest(s, sampled, slot, attempt)
  rememberOutputLimit(
    out.request,
    out.request.maxTokens === sampled.request.maxTokens
      ? (options.sampling?.maxTokens ?? s.preset.model.maxTokens)
      : out.request.maxTokens,
  )
  const prepared = attachAssembly({ ...out, stamp }, assembly)
  prepared.notes.push(...(await summaryBridgeRows(s, surface)), ...(await toolImageLabelRows(s, out.media)))
  // A request normally asks for the preset's thinking level. One that asks for another says so.
  const preset = s.preset.model.thinking[slot]
  if (thinking !== preset)
    prepared.notes.push(s.ev('x/core/request-thinking', { slot, thinking, preset }, { ignorable: true }))
  prepareAction(s, history, prepared, op.meta.triggerSeq)
  return rememberHistory(
    prepareToolAvailability(prepared, {
      imageInput: computerUseAllowed,
      defaultSelection: options.tools === undefined,
      ...(assembly ? { deferred: new Set(assembly.deferred), helpers: new Set(assembly.helpers) } : {}),
    }),
    history,
  )
}

function composeAdmissionWire(s: SessionImpl, out: DeriveOutput, initial: DeriveOutput) {
  const wire = toProviderRequest(out.request, {
    sessionKey: s.key,
    derivedHash: out.header.derived_hash,
    compactionBoundary: s.d.surface
      .nodes()
      .findLast((n) => n.masked && out.request.messages.some((m) => m.seq === n.seq))?.masked?.end,
  })
  bindPreparedWire(wire, initial)
  return wire
}

function admissionEstimate(s: SessionImpl, wire: WireBody, projectPreparedWire: boolean) {
  return projectPreparedWire
    ? estimateTokens(canonicalJson({ system: wire.system, messages: wire.messages, tools: wire.tools }))
    : ((s.latest('budget.state') as BudgetState | undefined)?.lastPreflight?.tokens ?? 0)
}

/** Shared request admission, including image bounds, tree reservations and overage disposition. */
export async function admitInferenceRequest(
  s: SessionImpl,
  initial: DeriveOutput,
  projectPreparedWire = false,
): Promise<
  | {
      output: DeriveOutput
      wire: WireBody
      inputTokens?: number
      window?: { input: number; limit: number }
      calibration: Awaited<ReturnType<typeof countCalibration>>
    }
  | StepOutcome
> {
  let out: DeriveOutput = initial
  const slot = out.request.model.slot
  const target = { route: out.request.model.route, model: out.request.model.model }
  const hard = s.turn?.hardBudgetCap !== undefined
  const treeApplies = await treeBudgetApplies(s)
  const record = resolvedModelRecord(s.d.provider, target)
  if (hard && (!record || record.pricingUnknown)) {
    await s.endTurn('budget')
    return { phase: 'terminal', reason: 'budget' }
  }
  const remint = (limit: number) => {
    const { request, derivedHash } = remintRequestWithMaxTokens(out.request, out.media, limit)
    out = { ...out, request, header: { ...out.header, derived_hash: derivedHash } }
    return composeAdmissionWire(s, out, initial)
  }
  const owner = composeAdmissionWire(s, initial, initial)
  let wire = owner
  const contextError = contextBudgetError(s, slot, { system: wire.system, tools: wire.tools })
  if (contextError) {
    await s.endTurn('budget', { error: contextError })
    return { phase: 'terminal', reason: 'budget' }
  }
  const estimate = admissionEstimate(s, wire, projectPreparedWire)
  // A custom loop can replace messages, prompts or model slots after step admission. Recheck
  // its complete prepared wire so a tiny inbox prompt cannot authorize a large private request.
  const cap = s.turnBudgetCap()
  if (projectPreparedWire && cap !== null) {
    const overCap = await preparedWireOverCap(s, cap, estimate, target.model)
    if (overCap) return overCap
  }
  const strictBounds =
    typeof s.d.provider.catalogPricing === 'function' ||
    (!!s.d.log.contextIdentity && s.d.log.contextIdentity.metadata.contextPipeline.summary !== 'legacy')
  const pricedWire = !!s.d.provider.catalogPricing?.(target.route, target.model)
  const requested = requestedOutputLimit(initial.request, wire)
  if (treeApplies || pricedWire) {
    if (!record && strictBounds) {
      await s.endTurn('budget')
      return { phase: 'terminal', reason: 'budget' }
    }
    if (record) wire = remint(record.maxTokens)
  }
  let earlyCount: ProviderCountAttempt | undefined = measuredPrimaryCount(s, wire)
  const hostImages = hostImageMeasurement(s, out.header.media, estimate)
  const imageCount = wireImageCount(wire)
  let imageInputTokens: number | undefined
  const paidInput =
    hard && record && (record.cost.input > 0 || record.cost.cacheRead > 0 || record.cost.cacheWrite > 0)
  if (imageCount > 0 || paidInput) {
    const measured = await measureImageInput(s, wire, hostImages.measure, imageCount, estimate, earlyCount)
    earlyCount = measured.count
    imageInputTokens = measured.tokens
    if (s.ac.signal.aborted) {
      return finishAborted(s)
    }
    if (imageInputTokens === undefined) {
      await s.endTurn('budget')
      return { phase: 'terminal', reason: 'budget' }
    }
  }
  const unlistedWindow = !record && s.preset.model.contextWindow?.[slot]
  const preparedCap = wire.sampling?.maxTokens
  const checkPreparedCap = !!record && preparedCap !== undefined && requested !== preparedCap
  if (treeApplies || pricedWire || unlistedWindow || checkPreparedCap) {
    if (strictBounds || unlistedWindow || checkPreparedCap)
      earlyCount ??= await attemptProviderCount(s, wire, estimate)
    const quotedInput = () =>
      inputBound(s.d.provider, wire, earlyCount?.kind === 'counted' ? earlyCount.count.tokens : undefined)
    let inputTokens = strictBounds
      ? (quotedInput() ?? imageInputTokens)
      : (imageInputTokens ?? quotedInput() ?? wireInputUpperBound(wire))
    const window = Math.min(
      contextWindowFor(s, wire.route, wire.model, slot),
      record?.contextWindow ?? Infinity,
    )
    if (
      requested === undefined &&
      inputTokens != null &&
      inputTokens < window &&
      (wire.sampling?.maxTokens ?? Infinity) > window - inputTokens
    ) {
      const fitted = await fitImplicitOutput(
        s,
        remint,
        window,
        inputTokens,
        estimate,
        hostImages.measure,
        strictBounds,
      )
      wire = fitted.wire
      earlyCount = fitted.count
      inputTokens = fitted.input
      if (imageCount) imageInputTokens = inputTokens ?? undefined
    }
    if (
      inputTokens == null ||
      (requested !== undefined && inputTokens + requested > window) ||
      ((strictBounds || record || unlistedWindow) &&
        !fitsPrimaryBounds(s.d.provider, wire, record, inputTokens, window))
    ) {
      await s.endTurn('budget')
      return { phase: 'terminal', reason: 'budget' }
    }
    if (treeApplies) {
      const free = hard && !!record && !record.pricingUnknown
      const holdInput = primaryHoldInput(!!paidInput, free, earlyCount, inputTokens)
      if (holdInput === null) {
        await s.endTurn('budget')
        return { phase: 'terminal', reason: 'budget' }
      }
      const factor = hard && record ? s.d.provider.bindPricing?.(wire, record) : undefined
      const { tree, reservedInput } = await reservePrimaryInput(s, wire, owner, holdInput, earlyCount, {
        ...(record ? { quotedCost: record.cost } : {}),
        ...(factor === undefined ? {} : { creditsPerUsd: factor }),
        ...(out.request.maxTokens === undefined ? {} : { maxOutputTokens: out.request.maxTokens }),
      })
      if (tree !== 'ok') return { phase: 'terminal', reason: tree.reason }
      const bound = treePermitOf(s, owner)
      if (bound?.maxTokens !== undefined && bound.maxTokens !== out.request.maxTokens) {
        const previousDerivedHash = wire.derivedHash
        wire = await releaseTreeReservationOnError(s, owner, () => remint(bound.maxTokens!))
        if (previousDerivedHash !== wire.derivedHash) {
          earlyCount = await releaseTreeReservationOnError(s, owner, () =>
            attemptProviderCount(s, wire, estimate),
          )
          const finalInput =
            quotedInput() ??
            (imageCount
              ? await releaseTreeReservationOnError(s, owner, () => hostImages.measure(wire, imageCount))
              : strictBounds
                ? undefined
                : wireInputUpperBound(wire))
          if (
            finalInput == null ||
            finalInput > inputTokens ||
            primaryReservationInput(s, wire, finalInput, earlyCount) > reservedInput ||
            s.ac.signal.aborted ||
            !fitsPrimaryBounds(
              s.d.provider,
              wire,
              resolvedModelRecord(s.d.provider, target),
              finalInput,
              contextWindowFor(s, wire.route, wire.model, slot),
            )
          ) {
            await releaseTreeReservation(s, owner)
            if (s.ac.signal.aborted) return finishAborted(s)
            await s.endTurn('budget')
            return { phase: 'terminal', reason: 'budget' }
          }
          if (imageCount) imageInputTokens = finalInput
        }
        if (wire.sampling?.maxTokens !== out.request.maxTokens) {
          await releaseTreeReservation(s, owner)
          await s.endTurn('budget')
          return { phase: 'terminal', reason: 'budget' }
        }
      }
    }
  }
  // The recount, before anything is announced and before anything is sent. A request the preset
  // wants counted is held to the cap here, where the request finally exists — refusing it after the
  // intent row would leave an effect nobody can settle, for a call that never happened.
  const cal = await releaseTreeReservationOnError(s, owner, () =>
    countCalibration(
      s,
      wire,
      estimate,
      earlyCount,
      earlyCount?.kind === 'unavailable' ? imageInputTokens : undefined,
    ),
  )
  const denied = cal.deny ? await settleCountDeny(s, owner, cal) : undefined
  if (denied) return denied
  if (s.ac.signal.aborted) {
    await releaseTreeReservation(s, owner)
    return finishAborted(s)
  }
  let projection: Awaited<ReturnType<typeof verifyProjectedPrimary>>
  try {
    checkStrictPrimarySend(s, wire, initial.notes)
    projection = await verifyProjectedPrimary(s, wire, initial, cal.attempt ?? earlyCount, hostImages.tokens)
  } catch (error) {
    await releaseTreeReservation(s, owner)
    if (!(error instanceof CoreError && error.code === 'E_BUDGET')) throw error
    await s.endTurn('budget')
    return { phase: 'terminal', reason: 'budget' }
  }
  admittedAssembly(initial, out)
  bindToolAvailability(initial, wire)
  bindPreparedWire(wire, initial, projection?.check)
  bindPrimaryPermit(owner, wire)
  return {
    output: out,
    wire,
    ...(projection ? { window: projection.window } : {}),
    ...(imageCount ? { inputTokens: admittedInputTokens(wire, earlyCount) } : {}),
    calibration: cal,
  }
}

export async function runInference(s: SessionImpl): Promise<StepOutcome> {
  const op = s.op()
  const t = s.turn
  if (!op || !t) return { phase: 'idle' }
  const admission = await builtinBudgetPreflight(s, true)
  if (admission !== 'ok') return { phase: 'terminal', reason: admission.reason }

  if (
    op.phase.kind === 'inference' &&
    op.phase.gen.status === 'retry_wait' &&
    s.d.clock() < Date.parse(op.phase.gen.notBefore)
  )
    return { phase: 'inference' }
  // A turn whose usage could not be recorded does not get to spend more: the ledger seam is the
  // only record that the spend happened, so an unrecordable spend is refused rather than made.
  if (t.ledgerFailed) {
    await s.endTurn('error', {
      error: { code: 'LEDGER_FAILED', message: 'usage ledger unavailable; refusing inference' },
    })
    return { phase: 'terminal', reason: 'error' }
  }
  const codeTool = t.snapshot.byName.get('run_code')
  if (s.preset.disclosure === 'code' && (!codeTool || codeTool.meta.deferLoading)) {
    await s.endTurn('error', {
      error: { code: 'CODE_RUNTIME_UNAVAILABLE', message: 'code disclosure requires a loaded run_code tool' },
    })
    return { phase: 'terminal', reason: 'error' }
  }
  const step = op.step + 1
  const hooked = await beforePrimaryStep(s, step)
  if (hooked !== 'ok') return hooked
  const attempt = op.phase.kind === 'inference' ? op.phase.gen.attempt : 0
  // Both computed before the contributions rather than after them, because an operation writing a
  // prompt section about this request has to describe the request that is actually sent. Recomputing
  // either one downstream would let the two answers drift, and the drift would read as a prompt that
  // names a model the turn did not go to or a tool the model was never offered.
  const slot = 'primary'
  const target = resolveModel(s, slot)
  const revision = requestEvidenceRevision(s)
  const closing = closingRequest(s)
  const preparedOutput = await prepareClosingRequest(s, closing, prepareInferenceRequest)
  if ('phase' in preparedOutput) return preparedOutput
  let out: DeriveOutput = preparedOutput
  const ctx: OpContext = {
    session: s,
    preset: s.preset,
    state: op,
    snapshot: toolsForModel(t.snapshot, s.computerUseAllowed(target)),
    signal: s.ac.signal,
    disclosed: out.request.tools.map((tool) => tool.name),
    model: { slot, ...target },
  }
  const memoryRevision = requestMemoryRevision(out.request)
  const mintedPrefix = {
    ...(memoryRevision === undefined ? {} : { memoryRevision }),
    sections: out.request.sections,
    tools: out.request.tools,
    model: out.request.model,
    ...(out.request.samplingParams ? { samplingParams: out.request.samplingParams } : {}),
  }
  // Converted here rather than at the call to `infer`, because the recount below has to be given the
  // body that will actually be sent: counting the derived shape would bill against a request the
  // provider never sees. Tools, system, and messages are all on that wire; omitting any of them
  // lets a legal request reserve below the bytes that actually ship.
  const admitted = await admitInferenceRequest(s, out)
  if ('phase' in admitted) return admitted
  out = admitted.output
  const wire = admitted.wire
  const cal = admitted.calibration
  await releaseTreeReservationOnError(s, wire, () =>
    recordRequestComposition(s, out, wire, step, actionBinding(preparedOutput)),
  )
  const retained = primaryRecount(s)
  const offered = new Set(wire.tools.map((tool) => tool.name))
  const started = await releaseTreeReservationOnError(s, wire, () =>
    commitInferenceDispatch(s, op, t, out, wire, cal, preparedOutput.stamp, revision, step, attempt, slot),
  ).catch(async (error) => {
    if (!(error instanceof TurnAdmissionStopped)) throw error
    await closeStoppedAdmission(s, op.meta.turn)
    return undefined
  })
  if (!started) return finishAborted(s)
  const { effect, header, effectIntentSeq, headerSeq } = started
  const sessionSignal = s.ac.signal
  const prefixAttempts = observePrefixAttempts(s, out, step)
  const action = bindAction(preparedOutput, offered)
  const execution = new ModelExecution(s, {
    publicationCheck: publicationCheck(preparedOutput),
    ...(action ? { action } : {}),
    ...(prefixAttempts ? { transport: prefixAttempts.transport } : {}),
    ...(admitted.inputTokens === undefined ? {} : { inputTokens: admitted.inputTokens }),
    softClosing: closing === 'deadline',
    wire,
    header,
    effect,
    headerSeq,
    intentSeq: effectIntentSeq,
    signal: sessionSignal,
    context: ctx,
    turnId: op.meta.turn,
    step,
    memory: t,
  })
  const recapScope = await recapTurnScope(s, op.meta.triggerSeq)
  const streams = new PublishedStreams(recapScope === 'ordinary', !!action)
  let text = ''
  let thinking = ''
  let buffered = ''
  // The kind the buffer currently holds. One buffer, not two, so a switch between reasoning and
  // visible text flushes rather than interleaving two streams into one row out of order.
  let bufferedKind: 'text' | 'thinking' = 'text'
  let sentWritten = false
  let firstChunkFlushed = false
  let outputStarted = false
  let outputCut = false
  // Set once the settling rows are admitted; after that the settlement itself carries the text.
  let settleAdmitted = false
  let outputAt = 0
  let outputChars = 0
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let flushQueue = Promise.resolve()
  let flushFailure: { error: unknown } | undefined
  // A failed output flush interrupts the shared Core transport, even if the provider ignores abort.
  const streamAbort = execution.controller
  const outputRow = (state: 'started' | 'progress' | 'interrupted'): EventInput =>
    s.ev(
      'assistant/output',
      {
        state,
        effectId: effect.effectId,
        chars: { text: text.length, thinking: thinking.length },
        estimatedTokens: estimateTokens(text + thinking),
        ...(state === 'interrupted'
          ? {
              content: [
                ...(thinking && streams.visible('thinking') ? [{ type: 'thinking', text: thinking }] : []),
                ...(text && streams.visible('text') ? [{ type: 'text', text }] : []),
              ],
            }
          : {}),
      },
      { origin: 'model' },
    )
  /** The text said so far, once, for a stream that is stopping before its answer is written. */
  const cutRow = (): EventInput[] => {
    if (!outputStarted || outputCut || settleAdmitted) return []
    outputCut = true
    return [outputRow('interrupted')]
  }
  const onSessionAbort = (): void => {
    // A session abort is also how a close stops a running inference, and close seals the log before
    // this inference's own error path can write anything. append admits synchronously and close
    // drains what it admitted, so recording the text here, in the abort callback, is what keeps it.
    const cut = cutRow()
    if (cut.length > 0) void s.d.log.append(cut).catch(() => undefined)
    streamAbort.abort(sessionSignal.reason)
  }
  if (sessionSignal.aborted) onSessionAbort()
  else sessionSignal.addEventListener('abort', onSessionAbort, { once: true })
  const calls: Array<{ name: string; args: unknown; via: string }> = []
  const deviations: EventInput[] = []
  let done: Extract<InferenceEvent, { type: 'done' }> | undefined
  let error: Extract<InferenceEvent, { type: 'error' }> | undefined
  let partialTool = false
  let unparsed = false
  const deviation = (rule: string, sampleHash: string): EventInput => {
    // Observe category: fire-and-forget, and `.catch` keeps a failing hook from ever blocking the
    // `format/deviation` ledger row it sits beside — unlike the transform hooks above, which do get
    // to reject the whole dispatch.
    if (s.hooks.formatDeviation)
      void s.hooks.formatDeviation({ rule, model: target.model, sampleHash }).catch(() => undefined)
    return s.ev('format/deviation', {
      rule,
      model: target.model,
      sampleHash,
      parserVersion: out.header.parser_version,
    })
  }
  const cancelFlushTimer = (): void => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
  }
  const flush = async (): Promise<void> => {
    cancelFlushTimer()
    if (flushFailure) throw flushFailure.error
    if (buffered) {
      const delta = buffered
      const kind = bufferedKind
      buffered = ''
      const streamed = kind === 'text' ? text : thinking
      const offset = streamed.length - delta.length
      // Rows are appended by direct calls, so they are admitted in call order: a cut recorded by
      // the abort callback always lands after every count written before it. The promise only
      // carries a failure to the inference owner.
      const written = (row: EventInput): void => {
        const pending = s.d.log.append([row]).then(() => undefined)
        // Streaming writes report to flushQueue; per-delta diagnostics would duplicate that failure.
        pending.catch(() => undefined)
        flushQueue = Promise.all([flushQueue, pending]).then(() => undefined)
      }
      if (!outputStarted) {
        // The start marker is committed before any viewer sees text, so the node a viewer joins the
        // stream through always exists by the time its first preview arrives.
        outputStarted = true
        outputAt = s.d.clock()
        outputChars = text.length + thinking.length
        written(outputRow('started'))
        await flushQueue
      }
      if (streams.visible(kind))
        s.preview.publish({ lane: s.lane, effectId: effect.effectId, stream: kind, offset, delta })
      const now = s.d.clock()
      const said = text.length + thinking.length
      if (!outputCut && now - outputAt >= OUTPUT_PROGRESS_MS && said !== outputChars) {
        outputAt = now
        outputChars = said
        written(outputRow('progress'))
      }
    }
    await flushQueue
  }
  const armFlushTimer = (): void => {
    if (flushTimer !== undefined || !buffered) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      // There is no consumer to await from a timer callback. Retain the rejection and surface it
      // from the next stream event or the final flush; an unhandled rejection would tear down the
      // process while the inference operation is still the one responsible for the error.
      void flush().catch((error: unknown) => {
        flushFailure = { error }
        streamAbort.abort(error)
      })
    }, CHUNK_FLUSH_MS)
  }
  const emit = async (kind: 'text' | 'thinking', delta: string): Promise<void> => {
    // Empty provider deltas carry no visible information and must not consume the first-flush
    // guarantee. Some adapters emit an empty boundary while assembling a response.
    if (!delta) return
    if (buffered && bufferedKind !== kind) await flush()
    bufferedKind = kind
    buffered += delta
    if (!firstChunkFlushed) {
      firstChunkFlushed = true
      await flush()
    } else if (buffered.length >= CHUNK_FLUSH) await flush()
    else armFlushTimer()
  }
  const untrackPreview = s.preview.track(
    effect.effectId,
    () => ({
      lane: s.lane,
      effectId: effect.effectId,
      text,
      thinking,
    }),
    streams,
  )
  try {
    for await (const ev of execution.stream()) {
      if (ev.type === 'sent') {
        t.lastPrefix = mintedPrefix
        sentWritten = true
      } else if (ev.type === 'text_delta') {
        text += ev.delta
        await emit('text', ev.delta)
      } else if (ev.type === 'thinking_delta') {
        thinking += ev.delta
        await emit('thinking', ev.delta)
      } else if (ev.type === 'toolcall_delta') partialTool = true
      else if (ev.type === 'toolcall_end') {
        calls.push({ name: ev.call.name, args: ev.call.args, via: ev.via })
        if (ev.via !== 'native')
          deviations.push(
            deviation(ev.via, sha256Hex(canonicalJson({ name: ev.call.name, args: ev.call.args }))),
          )
      } else if (ev.type === 'deviation') {
        unparsed = true
        deviations.push(deviation('unparsed', ev.sampleHash))
      } else if (ev.type === 'done') done = ev
      else if (ev.type === 'error') {
        error = action ? { ...ev, message: 'Action response interrupted before verification.' } : ev
        break
      }
    }
  } catch (err) {
    cancelFlushTimer()
    error = {
      type: 'error',
      reason: sessionSignal.aborted ? 'aborted' : 'error',
      code: sessionSignal.aborted ? 'ABORTED' : 'TRANSPORT',
      message: action
        ? 'Action response interrupted before verification.'
        : err instanceof Error
          ? err.message
          : String(err),
      retryable: !sessionSignal.aborted,
    }
  }
  // The listener stays until the settling rows are admitted: a close that lands after the stream
  // has ended but before the settlement is written would otherwise take the whole text with it.
  const settle = async (): Promise<StepOutcome> => {
    cancelFlushTimer()
    await prefixAttempts?.record()
    try {
      await flush()
    } finally {
      untrackPreview()
    }
    if (!error && !sentWritten) {
      error = {
        type: 'error',
        reason: 'error',
        code: 'TRANSPORT',
        message: 'missing sent',
        retryable: true,
      }
    }
    // A step spans this inference plus the tools it asks for. Every exit that does not hand the step
    // to the tools phase closes it here: an open step makes the next step/start illegal and blocks
    // turn/end, so a retry, a drain and a compaction would all be unreachable without this.
    const stepEnd = (): EventInput => s.ev('step/end', { turn: op.meta.turn, step })
    const cur = s.op() as OpStateObj
    const complete = !error && done?.reason === 'stop' && !partialTool && !unparsed
    const terminal = await settleClosing(s, closing, execution, cur, stepEnd(), text, calls.length, !complete)
    if (terminal) return terminal
    if (error) {
      // Admitted now rather than with the settlement: the hooks and the lock ahead of the settlement
      // can outlast a close, and close only drains what was admitted before it sealed the log.
      const cut = cutRow()
      if (cut.length > 0) void s.d.log.append(cut).catch(() => undefined)
      return settleInferenceFailure(
        s,
        execution,
        cur,
        error,
        attempt,
        stepEnd(),
        outputStarted || calls.length > 0,
      )
    }

    const events: EventInput[] = []
    const truncated = done?.reason === 'length'
    if (action) text = calls.length || truncated ? '' : actionAnswer(action)
    const empty = !truncated && !unparsed && !calls.length && !text.trim()
    const exhausted = empty && attempt + 1 >= s.preset.model.retry.maxAttempts
    // An empty text block is not shipped. It is content the model never produced, it goes back to the
    // provider on the next request as part of the assistant turn, and a provider that rejects empty
    // text blocks refuses the whole request over a block core invented.
    const stopReason = truncated ? 'max_tokens' : calls.length ? 'tool_use' : 'end_turn'
    const rawContent = [
      ...(thinking || done?.thinkingSignature
        ? [
            {
              type: 'thinking' as const,
              text: thinking,
              ...(done?.thinkingSignature ? { signature: done.thinkingSignature } : {}),
            },
          ]
        : []),
      ...(text ? [{ type: 'text' as const, text }] : []),
    ]
    const { content, event } =
      stopReason === 'tool_use'
        ? { content: rawContent, event: undefined }
        : await guardRecapMessage(s, rawContent, op.meta.triggerSeq, recapScope)
    if (event) events.push(event)
    await s.loopEvents.dispatch(
      'after_model_response',
      { content, stopReason },
      loopEventContext(s, sessionSignal),
    )
    events.push(
      s.ev(
        'assistant/message',
        { content, stopReason, requestSeq: usesLayeredAssembly(s) ? headerSeq : s.lastSeq },
        { origin: 'model' },
      ),
    )
    const planned = planModelToolCalls(s, t, calls, offered, truncated, events)
    if (usesLayeredAssembly(s)) bindCallRows(events, headerSeq)
    events.push(...deviations, ...execution.rows('ok', false))
    if (empty) {
      events.push(s.ev('x/core/empty-response', { attempt, exhausted }, { ignorable: true }))
      if (!exhausted)
        events.push(
          s.ev('user/message', {
            content: [
              {
                type: 'text',
                text: 'No visible answer or tool call was returned. Continue the task with a visible answer or a tool call.',
              },
            ],
            kind: 'runtime_context',
          }),
        )
    }
    const continuing =
      truncated &&
      !unparsed &&
      !partialTool &&
      !calls.length &&
      (await appendContinuation(s, cur, events, text, thinking))
    if ((truncated && !continuing) || unparsed)
      events.push(
        s.ev('user/message', {
          content: [
            {
              type: 'text',
              text: truncated
                ? 'Output limit reached; this turn stopped and its unfinished tool calls were discarded. Continue with smaller tool calls and build large files incrementally, or configure a higher request output allowance.'
                : 'INVALID_TOOL_CALL_FORMAT: a tool call was emitted as text and was not executed.',
            },
          ],
          kind: 'runtime_context',
        }),
      )
    if (planned.length === 0) events.push(stepEnd())
    const assistantAt = events.findIndex((e) => e.type === 'assistant/message')
    // The assistant message's own sequence number, computed from the number this batch's first row
    // will be committed at rather than from `lastSeq` read before the queue. Everything the turn is
    // addressed by hangs off it — `batch.assistantSeq`, every `argsSeq`, `latestAssistantSeq` — so a
    // row landing between the guess and the append would misname all of them at once.
    await execution.commit(events, (curOp, nextSeq) => {
      action?.check()
      settleAdmitted = true
      const base = curOp ?? cur
      const assistantSeq = (nextSeq + assistantAt) as Seq
      return planned.length
        ? withPhase(
            base,
            {
              kind: 'tools',
              batch: {
                assistantSeq,
                calls: planned.map((p, i) => ({ ...p, argsSeq: assistantSeq + 1 + i })),
              },
            },
            { latestAssistantSeq: assistantSeq },
          )
        : withPhase(
            base,
            exhausted
              ? {
                  kind: 'failure_drain',
                  error: {
                    code: 'FORMAT',
                    message: 'Model returned no visible answer or tool call; retries exhausted.',
                  },
                  provenance: { kind: 'inference' },
                }
              : empty || continuing
                ? { kind: 'inference', gen: { status: 'ready', attempt: attempt + 1 } }
                : truncated
                  ? {
                      kind: 'failure_drain',
                      error: {
                        code: 'OUTPUT_LIMIT',
                        message:
                          'Model output limit reached. Use smaller requests or increase model.max_tokens before continuing.',
                      },
                      provenance: { kind: 'inference' },
                    }
                  : {
                      kind: 'checkpoint',
                      continuation: unparsed ? 'need_assistant' : 'may_finish',
                      triggerSeq: op.meta.triggerSeq,
                    },
            { latestAssistantSeq: assistantSeq },
          )
    })
    // The receipt belongs to this committed answer, never to a continuation or a tool exchange.
    const answered = complete && !action && !empty && calls.length === 0
    if (answered && retained?.useOutputLimitOnly && execution.withinWindow(admitted.window))
      retained.answeredAt = s.opSeq()
    if (planned.length && usesLayeredAssembly(s))
      rememberToolStep(t, wire, effect.effectId, step, effectIntentSeq)
    return {
      phase: planned.length
        ? 'tools'
        : (truncated && !continuing) || exhausted
          ? 'failure_drain'
          : empty || continuing
            ? 'inference'
            : 'checkpoint',
    }
  }
  let settlement: { ok: true; result: StepOutcome } | { ok: false; error: unknown }
  try {
    settlement = { ok: true, result: await settle() }
  } catch (error) {
    settlement = { ok: false, error }
  } finally {
    sessionSignal.removeEventListener('abort', onSessionAbort)
  }
  if (!settlement.ok) {
    // run() owns the terminal transaction. A separate fallback settlement here would split cost
    // and effect from step/end + turn/end; direct step callers leave the same facts for resume.
    execution.deferSettlement()
    throw settlement.error
  }
  if (!execution.settled)
    await execution.commit(execution.rows(execution.outcome, execution.outcome !== 'ok'), (cur) => cur)
  return settlement.result
}
