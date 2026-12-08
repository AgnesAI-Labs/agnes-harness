import type { Conflict, ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError, type Event, type Seq } from '@agnes/core-common/types'
import { estimateTokens } from '@agnes/extension-api'
import {
  type ArtifactJob,
  type AssistantMessage,
  type AssistantOutput,
  type CostLedger,
  type EffectIntent,
  type EffectSettled,
  isEventType,
  type ModelSettings,
  normalize,
  type OpState,
  type SessionStart,
  type SlotFillView,
  type ThinkingLevel,
  type ToolCall,
  ToolReviewFact,
  UI_SLOT_MAX_BYTES,
  UI_SLOT_TABLE,
  type UINode,
  type UIProjectionNodeChange,
  type UIProjectionTurnChange,
  type UITimeline,
  type UITimelinePatch,
  type UITurn,
  type UsageView,
  type UserMessage,
  validateAgainst,
  validateSlotPayload,
} from '@agnes/protocol'
import { SlotFillView as SlotFillSchema } from '@agnes/protocol/gen/agnes-v1'
import { INPUT_DELIVERED_BY_EVENT, inlineDeliveredBy, markDelivered } from '../log/delivery-marker.js'
import { contextAnchorOf } from '../reduce/anchor.js'
import { reduce } from '../reduce/reducer.js'
import { initialState, type LedgerState, MAINTENANCE_LANE } from '../reduce/state.js'
import {
  type ApprovalNode,
  approvalFactsOf,
  approvalSubject,
  approvalToolReference,
  automaticToolPermission,
  prefixGrantOf,
  reconcileTool,
} from './approval-subject.js'
import {
  applyCacheHealthEvent,
  type CacheHealthState,
  cacheHealthView,
  initialCacheHealthState,
} from './cache-health.js'
import { clipUtf16 as clip } from './clip.js'
import { pendingCommandId } from './pending-command-id.js'
import { createCostNode, SideCallDisplay } from './side-call-display.js'
import { SurfaceCache } from './surface.js'
import { initialToolNode } from './tool-node.js'
import { TurnProjection, turnsForNodes } from './turns.js'
import { fillInlineNodes, fillInlinePage } from './ui-inline-slots.js'
import { fillLiveSlots } from './ui-live-slots.js'
import { noticeNode } from './ui-notices.js'
import { placeNode, RefinementProjection } from './ui-refinement.js'
import { applyToolResultEvent } from './ui-tool-results.js'
import { addLaneShare, laneShares, recordCostRow, type UsageTotals } from './usage.js'

/** Generation belongs to the daemon's writer ownership, not to a core ledger projection. */
export type CoreUITimeline = Omit<UITimeline, 'generation'>
export type SlotFill = SlotFillView
export type SlotTrigger =
  | { kind: 'tool_result' | 'tool_call'; toolUseId: string }
  | { kind: 'turn_end' }
  | { kind: 'tick' }
/** The host supplies its bounded extension runner; core filters its output for this surface. */
export type SlotFillRunner = (surface: 'tui' | 'web' | 'channel', trigger: SlotTrigger) => Promise<SlotFill[]>
export type UIOptions = {
  sessionKey: string
  /** The program counter's live value, when the projection is taken at the head it belongs to. */
  op?: OpState
  upto?: Seq
  /** Exclusive watermark: the first applied event must have seq `afterSeq + 1`. */
  afterSeq?: Seq
  lane?: string
  surface?: 'tui' | 'web' | 'channel'
  fills?: SlotFillRunner
  /** Session registry cards decorate existing tool nodes without changing paging indices. */
  inlineFills?: SlotFillRunner
  /** Live status and action cards do not participate in transcript coordinates. */
  liveFills?: SlotFillRunner
  usage?: UsageView
}

export type CoreUITimelinePatch = Omit<UITimelinePatch, 'generation'>
export type CoreUIProjectionUpdate =
  | { kind: 'patch'; patch: CoreUITimelinePatch }
  | { kind: 'replace'; timeline: CoreUITimeline }
export type CoreUIOpeningResult = {
  timeline: CoreUITimeline
  hasEarlier: boolean
  startIndex: number
  totalNodes: number
}
export type CoreUIHistoryPage = {
  sessionId: string
  cut: Seq
  nodes: UINode[]
  turns: UITurn[]
  hasEarlier: boolean
  startIndex: number
  totalNodes: number
}
export type UIProjectionUsageOptions = {
  route: string
  model: { id: string; contextWindow: number; maxTokens?: number }
  thinking: ThinkingLevel
  settings?: ModelSettings
  autoCompact: boolean
  compactAt?: number
}

type ToolNode = Extract<UINode, { kind: 'tool' }>
type AssistantNode = Extract<UINode, { kind: 'assistant' }>
const text = (blocks: ReadonlyArray<{ type: string; text?: string }>, kind = 'text') =>
  blocks
    .filter((block) => block.type === kind)
    .map((block) => block.text ?? '')
    .join('')

type JournalEntry = {
  seq: Seq
  changes: UIProjectionNodeChange[]
  turnChanges: UIProjectionTurnChange[]
  bytes: number
}
const DEFAULT_JOURNAL_EVENTS = 2048
const DEFAULT_JOURNAL_BYTES = 4 * 1024 * 1024
const encoder = new TextEncoder()
type BoundedNodePage = {
  nodes: UINode[]
  hasEarlier: boolean
  startIndex: number
  totalNodes: number
}

/**
 * Selects a backwards page without cloning the full timeline. Nodes are indivisible protocol
 * values: an individually oversized node is returned alone so the transport can explicitly reject
 * it instead of silently skipping history or returning an empty, non-advancing page.
 */
export const boundedTimelinePage = (
  source: readonly UINode[],
  beforeIndex: number,
  maxNodes: number,
  maxBytes: number,
  extraBytes?: (node: UINode) => number,
): BoundedNodePage => {
  const totalNodes = source.length
  const end = Math.min(beforeIndex, totalNodes)
  let start = end
  let bytes = 2 // JSON array brackets
  while (start > 0 && end - start < maxNodes) {
    const next = source[start - 1]
    if (!next) break
    const nextBytes =
      encoder.encode(JSON.stringify(next)).byteLength + (start < end ? 1 : 0) + (extraBytes?.(next) ?? 0)
    if (start < end && bytes + nextBytes > maxBytes) break
    bytes += nextBytes
    start -= 1
  }
  return {
    nodes: source.slice(start, end).map((node) => structuredClone(node)),
    hasEarlier: start > 0,
    startIndex: start,
    totalNodes,
  }
}

/**
 * Page bytes for the turns a node brings into a page the first time, as a paging `extraBytes`.
 * Call it on nodes in paging order; each turn is charged once, by the given byte count.
 */
export const turnCharge = (
  turns: readonly UITurn[],
  turnBytes: (turn: UITurn) => number,
): ((node: UINode) => number) => {
  const byNode = new Map<string, UITurn[]>()
  for (const turn of turns)
    for (const id of turn.nodeIds) {
      const owners = byNode.get(id)
      if (owners) owners.push(turn)
      else byNode.set(id, [turn])
    }
  const charged = new Set<string>()
  return (node) => {
    let extra = 0
    for (const turn of byNode.get(node.id) ?? []) {
      if (charged.has(turn.id)) continue
      // The first turn brings the array brackets, each later one a comma.
      extra += (charged.size === 0 ? 2 : 1) + turnBytes(turn)
      charged.add(turn.id)
    }
    return extra
  }
}
const emptyTotals = (): UsageView['totals'] => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
})
const estimatedContentTokens = (event: Event): number => {
  const blocks = (event.data as { content?: Array<{ text?: string }> } | null)?.content ?? []
  return blocks.reduce((total, block) => total + estimateTokens(block.text ?? ''), 0)
}

let markIncompleteImpl: (cell: UIProjectionCell) => void

/**
 * The session-live form of the built-in UI projection. Opening a session replays the
 * committed ledger through this cell once; every later append applies exactly once at the log's
 * post-commit callback. The bounded journal is an optimization only: a cursor older than its floor
 * gets a full authoritative replacement from SessionImpl.
 */
export class UIProjectionCell {
  #complete = true

  static {
    markIncompleteImpl = (cell) => {
      cell.#complete = false
    }
  }

  /** False for a cell that starts after rows it never saw: it cannot stand in for a full replay. */
  get complete(): boolean {
    return this.#complete
  }
  private state: LedgerState = initialState()
  private readonly nodes: UINode[] = []
  private readonly nodeIndexes = new Map<string, number>()
  private readonly refinement = new RefinementProjection()
  private readonly tools = new Map<string, ToolNode>()
  private readonly approvals = new Map<string, ApprovalNode>()
  private readonly plans = new Map<string, string>()
  private readonly effectTools = new Map<string, string>()
  private readonly assistantEffects = new Map<string, AssistantNode>()
  // What each running inference has said so far by count, and which ones kept their text when cut.
  // The text itself never reaches this cell while streaming; only a cut stream records it.
  private readonly outputChars = new Map<string, number>()
  private readonly keptOutput = new Set<string>()
  private readonly completedResults: Array<{ seq: Seq; toolUseId: string }> = []
  private readonly turnEnds: Seq[] = []
  private activeInference: string | undefined
  private turn = 0
  private step = 0
  // The program counter's value from the register, once told. Until then the running operation
  // is inferred from the ledger alone, which is all a projection of a past cut has.
  private op: OpState | undefined = undefined

  private readonly usageTotals = emptyTotals()
  private readonly laneUsage = new Map<string, UsageTotals>()
  private readonly seenCostEffects = new Map<string, number>()
  private usageCredits = 0
  private hasCredits = false
  private creditsComplete = true
  private creditsGateway = true
  private usageUsdMicros = 0
  private hasBilling = false
  private incompleteBilling = false
  private reasoningComplete = true
  private allGateway = true
  private allSubscription = true
  private readonly contextSurface: SurfaceCache
  private contextBase: { seq: Seq; total: number } | undefined
  private contextTokensValue = 0
  private readonly turnsProjection = new TurnProjection()
  private readonly sideCallDisplay = new SideCallDisplay()
  private cacheHealth: CacheHealthState = initialCacheHealthState()

  private recording = false
  private journal: JournalEntry[] = []
  private journalBytes = 0
  private journalFloor = 0
  private applied = 0
  private readonly maxJournalEvents: number
  private readonly maxJournalBytes: number

  constructor(
    private readonly sessionKey: string,
    private readonly lane = 'main',
    limits: { maxEvents?: number; maxBytes?: number } = {},
  ) {
    this.contextSurface = new SurfaceCache(lane)
    this.maxJournalEvents = limits.maxEvents ?? DEFAULT_JOURNAL_EVENTS
    this.maxJournalBytes = limits.maxBytes ?? DEFAULT_JOURNAL_BYTES
  }

  get upto(): Seq {
    return this.state.lastSeq
  }

  apply(events: readonly Event[]): void {
    for (const raw of events) this.applyOne(raw)
  }

  /** Set the exclusive seq watermark before any rows are applied (child ledgers start after a fork). */
  startAfter(seq: Seq): void {
    if (this.applied !== 0) throw new TypeError('UI projection watermark can only be set before apply')
    if (!Number.isSafeInteger(seq) || seq < 0)
      throw new CoreError('E_ENVELOPE', 'UI afterSeq must be a nonnegative safe sequence number')
    this.state = { ...this.state, lastSeq: seq }
  }

  /** Tells the cell the program counter's current value; `null` means no operation is open. */
  setOp(op: OpState): void {
    this.op = op
  }

  /** Initial replay must not consume the live change budget or pretend old rows are fresh deltas. */
  sealReplay(): void {
    this.recording = true
    this.journal = []
    this.journalBytes = 0
    this.journalFloor = this.upto
  }

  diagnostics(): { applied: number; floor: number; entries: number; bytes: number } {
    return {
      applied: this.applied,
      floor: this.journalFloor,
      entries: this.journal.length,
      bytes: this.journalBytes,
    }
  }

  usage(options: UIProjectionUsageOptions): UsageView {
    const cost: UsageView['cost'] = this.hasBilling
      ? {
          usdMicros: Math.max(0, this.usageUsdMicros),
          source: this.allGateway && !this.incompleteBilling ? 'gateway' : 'estimated',
          subscription: this.allSubscription,
        }
      : undefined
    return {
      totals: { ...this.usageTotals },
      ...(this.hasCredits
        ? {
            credits: {
              amount: Math.max(0, this.usageCredits),
              source:
                this.creditsGateway && this.creditsComplete ? ('gateway' as const) : ('estimated' as const),
              complete: this.creditsComplete,
            },
          }
        : {}),
      reasoningComplete: this.seenCostEffects.size > 0 && this.reasoningComplete,
      billingComplete: this.hasBilling && !this.incompleteBilling,
      ...(cost ? { cost } : {}),
      context: {
        source: 'estimated',
        tokens: this.contextTokensValue,
        window: options.model.contextWindow,
        autoCompact: options.autoCompact,
        ...(options.compactAt === undefined ? {} : { compactAt: options.compactAt }),
      },
      model: {
        route: options.route,
        id: options.model.id,
        thinking: options.thinking,
        ...(options.settings ? { settings: options.settings } : {}),
        ...(options.model.maxTokens ? { maxTokens: options.model.maxTokens } : {}),
      },
      ...(Object.keys(cacheHealthView(this.cacheHealth)).length > 0
        ? { cache: cacheHealthView(this.cacheHealth) }
        : {}),
      ...laneShares(this.laneUsage, this.lane),
    }
  }

  async view(
    opts: Pick<UIOptions, 'surface' | 'fills' | 'inlineFills' | 'liveFills' | 'usage'> = {},
  ): Promise<CoreUITimeline> {
    const nodes = structuredClone(this.nodes)
    const tools = new Map(
      nodes.filter((node): node is ToolNode => node.kind === 'tool').map((node) => [node.toolUseId, node]),
    )
    if (opts.surface && opts.fills) {
      const surface = opts.surface
      const fill = async (trigger: SlotTrigger, seq: Seq, tool?: ToolNode) => {
        let results: SlotFill[]
        try {
          results = (await opts.fills?.(surface, trigger)) ?? []
        } catch {
          return
        }
        if (!Array.isArray(results)) return
        for (const [index, result] of results.entries()) {
          try {
            if (!validateAgainst(SlotFillSchema, result).ok) continue
            const row = UI_SLOT_TABLE[result.slot]
            if (!row?.surfaces.includes(surface) || !row.trigger.includes(trigger.kind)) continue
            if (!validateSlotPayload(result.slot, result.payload).ok) continue
            if (encoder.encode(JSON.stringify(result.payload)).byteLength > UI_SLOT_MAX_BYTES) continue
            const copy = structuredClone(result)
            if (result.slot === 'tool.card.inline' && tool) {
              tool.slots ??= []
              tool.slots.push(copy)
            } else {
              nodes.push({
                kind: 'slot',
                id: `${seq}#${result.slot}#${result.extId}#${index}`,
                seq,
                fill: copy,
              })
            }
          } catch {
            // Malformed extension output is discarded under the UI slots' open failure policy.
          }
        }
      }
      for (const trigger of this.completedResults)
        await fill(
          { kind: 'tool_result', toolUseId: trigger.toolUseId },
          trigger.seq,
          tools.get(trigger.toolUseId),
        )
      for (const seq of this.turnEnds) await fill({ kind: 'turn_end' }, seq)
      await fill({ kind: 'tick' }, this.upto)
    }
    await fillInlineNodes(nodes, opts)
    nodes.sort((a, b) => (a.seq ?? this.upto) - (b.seq ?? this.upto))
    const slots = await fillLiveSlots(opts)
    return { ...this.timeline(nodes, opts.usage), ...(slots ? { slots } : {}) }
  }

  /** The live turn list, not a copy; callers only read it. */
  get turnList(): readonly UITurn[] {
    return this.turnsProjection.turns
  }

  /**
   * Returns the live tail without first cloning every retained node. Dynamic extension fills are
   * the one deliberate slow path because their synthesized nodes do not exist in the cell; explicit
   * dynamic fills retain that path; registry inline cards decorate only the bounded page.
   */
  async opening(
    opts: Pick<UIOptions, 'surface' | 'fills' | 'inlineFills' | 'liveFills' | 'usage'> & {
      maxNodes: number
      maxBytes: number
      /** Bytes a turn adds to the page when a node first brings it in; turns are free when absent. */
      turnBytes?: (turn: UITurn) => number
    },
  ): Promise<CoreUIOpeningResult> {
    if (opts.fills) {
      const full = await this.view(opts)
      const page = boundedTimelinePage(
        full.nodes,
        full.nodes.length,
        opts.maxNodes,
        opts.maxBytes,
        opts.turnBytes && turnCharge(full.turns, opts.turnBytes),
      )
      return {
        timeline: { ...full, nodes: page.nodes, turns: turnsForNodes(full.turns, page.nodes) },
        hasEarlier: page.hasEarlier,
        startIndex: page.startIndex,
        totalNodes: page.totalNodes,
      }
    }
    const slots = await fillLiveSlots(opts, Math.min(UI_SLOT_MAX_BYTES, Math.floor(opts.maxBytes / 4)))
    const slotBytes = slots ? encoder.encode(JSON.stringify(slots)).byteLength : 0
    const pageBytes = Math.max(1, opts.maxBytes - slotBytes)
    const page = await fillInlinePage(
      boundedTimelinePage(
        this.nodes,
        this.nodes.length,
        opts.maxNodes,
        pageBytes,
        opts.turnBytes && turnCharge(this.turnsProjection.turns, opts.turnBytes),
      ),
      opts,
      opts.maxNodes,
      pageBytes,
      opts.turnBytes && turnCharge(this.turnsProjection.turns, opts.turnBytes),
    )
    return {
      timeline: {
        ...this.timeline(page.nodes, opts.usage, turnsForNodes(this.turnsProjection.turns, page.nodes)),
        ...(slots ? { slots } : {}),
      },
      hasEarlier: page.hasEarlier,
      startIndex: page.startIndex,
      totalNodes: page.totalNodes,
    }
  }

  /** A page ending at an exclusive, full-timeline node index. Returned nodes remain ascending. */
  history(
    cut: Seq,
    beforeIndex: number,
    maxNodes: number,
    maxBytes: number,
    turnBytes?: (turn: UITurn) => number,
  ): CoreUIHistoryPage {
    const page = boundedTimelinePage(
      this.nodes,
      beforeIndex,
      maxNodes,
      maxBytes,
      turnBytes && turnCharge(this.turnsProjection.turns, turnBytes),
    )
    return {
      sessionId: this.sessionKey,
      cut,
      ...page,
      turns: turnsForNodes(this.turnsProjection.turns, page.nodes, false),
    }
  }

  /** Returns null when the caller's baseline fell below the bounded live journal floor. */
  journalPatch(after: Seq, usage?: UsageView): CoreUITimelinePatch | null {
    if (!Number.isSafeInteger(after) || after < this.journalFloor || after > this.upto) return null
    const entries = this.journal.filter((entry) => entry.seq > after)
    if (after < this.upto) {
      let expected = after + 1
      for (const entry of entries) {
        if (entry.seq !== expected) return null
        expected += 1
      }
      if (expected !== this.upto + 1) return null
    }
    const latest = new Map<string, UIProjectionNodeChange>()
    const latestTurns = new Map<string, UIProjectionTurnChange>()
    for (const entry of entries)
      for (const change of entry.changes)
        latest.set(change.op === 'remove' ? change.id : change.node.id, structuredClone(change))
    for (const entry of entries)
      for (const change of entry.turnChanges)
        latestTurns.set(change.op === 'remove' ? change.id : change.turn.id, structuredClone(change))
    const removals = [...latest.values()].filter(
      (change): change is Extract<UIProjectionNodeChange, { op: 'remove' }> => change.op === 'remove',
    )
    const upserts = [...latest.values()]
      .filter((change): change is Extract<UIProjectionNodeChange, { op: 'upsert' }> => change.op === 'upsert')
      .sort((a, b) => a.index - b.index)
    const turnRemovals = [...latestTurns.values()].filter(
      (change): change is Extract<UIProjectionTurnChange, { op: 'remove' }> => change.op === 'remove',
    )
    const turnUpserts = [...latestTurns.values()]
      .filter((change): change is Extract<UIProjectionTurnChange, { op: 'upsert' }> => change.op === 'upsert')
      .sort((a, b) => a.index - b.index)
    const meta = this.metadata()
    return {
      sessionId: this.sessionKey,
      from: after,
      upto: this.upto,
      totalNodes: this.nodes.length,
      opState: meta.opState,
      pendingInputs: this.pendingInputs(),
      changes: [...removals, ...upserts],
      turnChanges: [...turnRemovals, ...turnUpserts],
      ...(meta.budget ? { budget: meta.budget } : {}),
      ...(usage ? { usage: structuredClone(usage) } : {}),
    }
  }

  private applyOne(raw: Event): void {
    if (raw.seq !== this.upto + 1)
      throw new CoreError('E_STORAGE_FAULT', 'UI projection cell received a non-contiguous ledger', {
        expectedSeq: this.upto + 1,
        actualSeq: raw.seq,
      })
    const event = isEventType(raw.type) ? normalize(raw) : raw
    const nextState = reduce(this.state, event)
    this.applyUsage(event)
    const isForkBoundary =
      event.type === 'session/start' && (event.data as { parent?: unknown } | null)?.parent !== undefined
    const turnUpdate =
      isForkBoundary || (event.lane ?? 'main') === this.lane
        ? this.turnsProjection.apply(event)
        : { changed: new Set<string>(), owner: undefined }
    const changed = this.applyNode(event)
    for (const node of this.refinement.apply(event, nextState, this.lane))
      changed.add(placeNode(this.nodes, this.nodeIndexes, node))
    for (const id of this.turnsProjection.associate(
      event,
      event.type === 'x/core/side-call-intent' ? [] : changed,
      turnUpdate.owner,
    ))
      turnUpdate.changed.add(id)
    this.state = nextState
    this.applied += 1
    if (this.recording) this.record(event.seq, changed, turnUpdate.changed)
  }

  private applyUsage(event: Event): void {
    this.cacheHealth = applyCacheHealthEvent(this.cacheHealth, event, this.lane)
    this.contextSurface.push([event])
    if (event.type === 'session/start' && (event.data as { parent?: unknown } | null)?.parent) {
      if ((event.data as unknown as SessionStart).delegation?.kind === 'spawn') {
        this.contextBase = undefined
        this.contextTokensValue = 0
      }
      Object.assign(this.usageTotals, emptyTotals())
      this.laneUsage.clear()
      this.seenCostEffects.clear()
      this.usageCredits = 0
      this.hasCredits = false
      this.creditsComplete = true
      this.creditsGateway = true
      this.usageUsdMicros = 0
      this.hasBilling = false
      this.incompleteBilling = false
      this.reasoningComplete = true
      this.allGateway = true
      this.allSubscription = true
      return
    }
    const lane = event.lane ?? 'main'
    // Background maintenance spends for the session too; it is counted, never part of the context.
    if (lane !== this.lane && !(lane === MAINTENANCE_LANE && event.type === 'cost/ledger')) return
    const anchor = lane === this.lane ? contextAnchorOf(event) : undefined
    if (anchor) {
      this.contextBase = { seq: anchor.seq, total: anchor.total }
      this.contextTokensValue = anchor.total
    }
    if (event.type === 'cost/ledger') {
      const row = event.data as CostLedger
      if (recordCostRow(row, event.seq, this.seenCostEffects) === undefined) return
      const boundary = this.state.session?.parent?.boundarySeq
      if (!row.adjustment || boundary === undefined || row.adjustment.of > boundary)
        addLaneShare(this.laneUsage, lane, row)
      if (row.adjustment) {
        if (boundary !== undefined && row.adjustment.of <= boundary) return
        if (this.hasCredits) this.usageCredits += row.adjustment.delta
        if (this.hasBilling && row.adjustment.usdMicrosDelta !== undefined)
          this.usageUsdMicros += row.adjustment.usdMicrosDelta
        return
      }
      if (row.credits !== undefined) {
        this.hasCredits = true
        this.usageCredits += row.credits
        this.creditsGateway &&= row.creditSource === 'gateway'
      } else this.creditsComplete = false
      this.usageTotals.input += row.tokens.input
      this.usageTotals.output += row.tokens.output
      this.usageTotals.cacheRead += row.tokens.cacheRead
      this.usageTotals.cacheWrite += row.tokens.cacheWrite
      this.usageTotals.reasoning += row.tokens.reasoning ?? 0
      this.reasoningComplete &&= row.tokens.reasoning !== undefined
      if (row.billing) {
        this.hasBilling = true
        this.usageUsdMicros += row.billing.usdMicros
        this.allGateway &&= row.billing.source === 'gateway'
        this.allSubscription &&= row.billing.subscription
      } else this.incompleteBilling = true
      return
    }
    if (!['user/message', 'assistant/message', 'tool/result'].includes(event.type)) return
    if (typeof event.surfaceOp === 'object') {
      const base = this.contextBase
      this.contextTokensValue = base?.total ?? 0
      for (const node of this.contextSurface.nodes()) {
        if (base && node.seq <= base.seq) continue
        this.contextTokensValue += estimatedContentTokens(node.event)
      }
    } else if (!this.contextBase || event.seq > this.contextBase.seq) {
      this.contextTokensValue += estimatedContentTokens(event)
    }
  }

  private applyNode(event: Event): Set<string> {
    const changed = new Set<string>(this.sideCallDisplay.observe(event))
    if ((event.lane ?? 'main') !== this.lane) return changed
    const { id, seq } = event
    const data = event.data
    // An extension's durable tool state can change an inline card before its result exists.
    if (
      event.type.startsWith('x/') &&
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      typeof data.toolUseId === 'string'
    ) {
      const tool = this.tools.get(data.toolUseId)
      if (tool?.status === 'running') changed.add(tool.id)
    }
    if (typeof event.surfaceOp === 'object') {
      const value = data as {
        content?: Array<{ type: string; text?: string }>
        customInstructions?: string
        tokensBefore?: number
        tokensAfter?: number
      }
      this.pushNode({
        kind: 'compaction',
        id,
        seq,
        range: [event.surfaceOp.start, event.surfaceOp.end],
        ...(value.content ? { summary: text(value.content) } : {}),
        ...(value.customInstructions !== undefined ? { customInstructions: value.customInstructions } : {}),
        ...(value.tokensBefore !== undefined ? { tokensBefore: value.tokensBefore } : {}),
        ...(value.tokensAfter !== undefined ? { tokensAfter: value.tokensAfter } : {}),
      })
      changed.add(id)
      return changed
    }
    switch (event.type) {
      case 'user/message': {
        const message = data as UserMessage
        if (message.kind === 'runtime_context') {
          // Hook notices and per-request fact snapshots ride the user/message
          // channel for ordering, but were never typed by the operator — keep
          // them out of the 'user' node kind so renderers don't disguise them
          // as user input.
          this.pushNode({ kind: 'context', id, seq, text: text(message.content) })
        } else {
          this.pushNode({
            kind: 'user',
            id,
            seq,
            content: structuredClone(message.content),
            ...(message.commandId ? { commandId: message.commandId } : {}),
            actorLabel: clip(event.actor.id, 128),
            origin: event.origin === 'system' ? 'system' : 'principal',
            ...(event.origin === 'system' && message.system
              ? { system: structuredClone(message.system) }
              : {}),
            ...inlineDeliveredBy(event, message),
          })
        }
        changed.add(id)
        break
      }
      case INPUT_DELIVERED_BY_EVENT:
        for (const marked of markDelivered(this.nodes, this.nodeIndexes, event)) changed.add(marked)
        break
      case 'effect/intent': {
        const intent = data as EffectIntent
        if (intent.kind === 'inference') this.activeInference = intent.effectId
        if (intent.tool) {
          this.effectTools.set(intent.effectId, intent.tool.toolUseId)
          const tool = this.tools.get(intent.tool.toolUseId)
          if (tool) {
            tool.status = 'running'
            changed.add(tool.id)
          }
          const parentId = intent.parentEffectId && this.effectTools.get(intent.parentEffectId)
          const parent = parentId ? this.tools.get(parentId) : undefined
          if (tool && parent) {
            tool.depth = (parent.depth ?? 0) + 1
            parent.children ??= []
            parent.children.push(tool.id)
            changed.add(tool.id)
            changed.add(parent.id)
          }
        }
        break
      }
      case 'assistant/output': {
        const output = data as AssistantOutput
        let node = this.assistantEffects.get(output.effectId)
        if (!node) {
          node = { kind: 'assistant', id, seq, text: '', streaming: true, effectId: output.effectId }
          this.assistantEffects.set(output.effectId, node)
          this.pushNode(node)
          changed.add(node.id)
        }
        this.outputChars.set(output.effectId, output.chars.text + output.chars.thinking)
        if (output.state === 'interrupted') {
          node.text = text(output.content)
          const thinking = text(output.content, 'thinking')
          if (thinking) node.thinking = thinking
          else delete node.thinking
          node.streaming = false
          this.keptOutput.add(output.effectId)
          changed.add(node.id)
        }
        break
      }
      case 'assistant/message': {
        const message = data as AssistantMessage
        const node = this.activeInference ? this.assistantEffects.get(this.activeInference) : undefined
        const final: AssistantNode = {
          kind: 'assistant',
          id,
          seq,
          text: text(message.content),
          streaming: false,
        }
        const thinking = text(message.content, 'thinking')
        if (thinking) final.thinking = thinking
        if (node) {
          node.seq = final.seq
          node.text = final.text
          node.streaming = false
          if (thinking) node.thinking = thinking
          else delete node.thinking
          changed.add(node.id)
        } else {
          this.pushNode(final)
          changed.add(final.id)
        }
        break
      }
      case 'effect/settled': {
        const settled = data as EffectSettled
        const node = this.assistantEffects.get(settled.effectId)
        if (node) {
          // Still streaming at settlement with no recorded text: the process that held the text died.
          if (node.streaming && !this.keptOutput.has(settled.effectId))
            node.lostChars = this.outputChars.get(settled.effectId) ?? 0
          node.streaming = false
          changed.add(node.id)
        }
        this.outputChars.delete(settled.effectId)
        this.keptOutput.delete(settled.effectId)
        if (this.activeInference === settled.effectId) this.activeInference = undefined
        break
      }
      case 'tool/call': {
        const planCall = data as { name?: string; toolUseId?: string; args?: { plan?: string } }
        if (
          planCall.name === 'exit_plan_mode' &&
          planCall.toolUseId &&
          typeof planCall.args?.plan === 'string'
        )
          this.plans.set(planCall.toolUseId, planCall.args.plan)
        const call = data as ToolCall
        const node = initialToolNode(id, seq, call)
        this.tools.set(call.toolUseId, node)
        this.pushNode(node)
        changed.add(id)
        break
      }
      case 'x/core/tool-argument-recovery':
      case 'tool/result': {
        applyToolResultEvent(event, this.tools, this.completedResults, changed)
        break
      }
      case 'x/approval/review': {
        if (event.origin !== 'system' || event.trust !== 'trusted') break
        const review = data as { toolUseId?: string; review?: unknown }
        const node = review.toolUseId ? this.tools.get(review.toolUseId) : undefined
        if (
          node &&
          event.sourceEventSeqs?.includes(node.seq) &&
          validateAgainst(ToolReviewFact, review.review).ok
        ) {
          node.review = structuredClone(review.review as ToolReviewFact)
          changed.add(node.id)
        }
        break
      }
      case 'x/core/permission-auto-allowed': {
        const evidence = data as {
          requestId?: string
          toolUseId?: string
          summary?: string
          reason?: string
          answeredBy?: import('@agnes/protocol').Actor
        }
        if (event.origin !== 'system' || event.trust !== 'trusted' || evidence.reason !== 'full-access') break
        const tool = evidence.toolUseId ? this.tools.get(evidence.toolUseId) : undefined
        this.pushNode({
          kind: 'approval',
          id,
          seq,
          state: 'decided',
          ...approvalToolReference(tool),
          summary: clip(evidence.summary ?? '', 4096),
          decidedSeq: seq,
          risk: 'always',
          options: [],
          decision: {
            verdict: 'allowed-once',
            via: 'full-access',
            reason: 'full-access',
            ...(evidence.answeredBy?.id ? { byLabel: evidence.answeredBy.id } : {}),
          },
        })
        if (tool && evidence.answeredBy && evidence.requestId) {
          tool.permissionDecision = automaticToolPermission(evidence.requestId, evidence.answeredBy)
          changed.add(tool.id)
        }
        changed.add(id)
        break
      }
      case 'decision/state': {
        const value = data as unknown as import('@agnes/protocol').DecisionSnapshot
        // Historical verifier gates are system failures, including before Core retires them.
        if (value.request.owner === 'core/gate' && value.request.sourcePackage === '@agnes/core') break
        const known = ['allowed-once', 'allowed-session', 'allowed-permanent', 'rejected']
        if (!value.request.spec.options.every((option) => known.includes(option))) break
        if (value.handle.sessionId === null) break
        const old = this.approvals.get(value.handle.id)
        const result = value.result
        const node: ApprovalNode = {
          kind: 'approval',
          id: old?.id ?? id,
          purpose: value.request.spec.purpose,
          category: value.request.category ?? 'question',
          seq: old?.seq ?? seq,
          state:
            value.invalidation || (result && result.reason !== 'answered')
              ? 'expired'
              : result
                ? 'decided'
                : 'pending',
          ...(result || value.invalidation ? { decidedSeq: old?.decidedSeq ?? seq } : {}),
          summary: clip(value.request.spec.prompt, 4096),
          ...(value.request.spec.presentation ? { presentation: value.request.spec.presentation } : {}),
          ...approvalSubject(value.request.spec.subject),
          ...approvalToolReference(this.tools.get(value.request.operationId)),
          // Core asking whether a call that lost its result ran: a reconciliation, not a permission.
          ...(value.request.owner === 'core/unknown-outcome'
            ? { reconcile: { tool: reconcileTool(value.request.spec.subject) } }
            : {}),
          // Core's command-prefix offer rides beside the options, never inside them: a client that
          // does not know it sees exactly the options it always saw.
          ...(result ? {} : prefixGrantOf(value.request.spec.subject)),
          ...(result ? {} : approvalFactsOf(value.request.spec.subject)),
          options: value.request.spec.options.map((option) =>
            option === 'allowed-once'
              ? 'allow_once'
              : option === 'allowed-session'
                ? 'allow_always'
                : option === 'allowed-permanent'
                  ? 'allow_permanent'
                  : 'reject_once',
          ),
          decisionRef: { ...value.handle, revision: value.revision },
          ...(value.request.expiresAt ? { expiresAt: value.request.expiresAt } : {}),
          ...(this.plans.has(value.request.operationId)
            ? { subjectText: this.plans.get(value.request.operationId)! }
            : {}),
          ...(result
            ? {
                decision: {
                  verdict: result.reason === 'answered' ? result.response.option : result.reason,
                  via:
                    result.reason === 'answered' && result.code === 'full-access' ? 'full-access' : 'human',
                  ...(value.invalidation
                    ? { reason: value.invalidation.code }
                    : result.reason === 'answered' && result.code === 'full-access'
                      ? { reason: 'full-access' }
                      : result.reason !== 'answered'
                        ? { reason: result.code }
                        : result.response.option === 'rejected'
                          ? { reason: 'user-rejected' }
                          : {}),
                  ...(result.reason === 'answered' ? { byLabel: result.answeredBy.id } : {}),
                },
              }
            : {}),
        }
        this.approvals.set(value.handle.id, node)
        if (old) this.nodes[this.nodeIndexes.get(old.id)!] = node
        else this.pushNode(node)
        changed.add(node.id)
        const subject = value.request.spec.subject as { source?: { toolUseId?: string } } | null
        const tool = this.tools.get(subject?.source?.toolUseId ?? value.request.operationId)
        if (tool && result?.reason === 'answered' && result.code === 'full-access') {
          tool.permissionDecision = automaticToolPermission(value.handle.id, result.answeredBy)
          changed.add(tool.id)
        }
        if (tool && value.request.owner === 'core/tool-permission' && !value.consumption) {
          tool.status =
            node.state === 'pending'
              ? 'awaiting_approval'
              : node.state === 'expired'
                ? 'cancelled'
                : result?.reason === 'answered' && result.response.option !== 'rejected'
                  ? 'planned'
                  : 'failed'
          changed.add(tool.id)
        }
        break
      }
      case 'cost/ledger': {
        const cost = data as CostLedger
        const node = createCostNode(event, cost)
        this.sideCallDisplay.attach(cost, node, id, event.lane ?? 'main')
        this.pushNode(node)
        changed.add(id)
        break
      }
      case 'artifact/job': {
        const job = data as ArtifactJob
        if (job?.ref) {
          this.pushNode({
            kind: 'artifact',
            id,
            seq,
            name: clip(job.jobId, 256),
            ref: structuredClone(job.ref),
          })
          changed.add(id)
        }
        break
      }
      case 'x/core/context-breakdown': {
        const info = data as ContextBreakdownDiag
        const sections = info.sections.map((section) => ({
          ...section,
          id: clip(section.id, 256),
          source: clip(section.source, 256),
        }))
        this.pushNode({ kind: 'context-sections', id, seq, sections })
        changed.add(id)
        break
      }
      case 'x/core/contribute-conflict': {
        const conflict = data as Conflict
        this.pushNode({
          kind: 'contribute-conflict',
          id,
          seq,
          key: clip(conflict.key, 256),
          ops: conflict.ops.map((op) => clip(op, 128)),
        })
        changed.add(id)
        break
      }
      case 'x/core/ledger-tail-recovered':
      case 'x/core/workspace-undo':
      case 'x/core/memory-external-change':
      case 'x/core/tool-source-pending': {
        const notice = noticeNode(event.type, id, seq, data)
        if (notice) this.pushNode(notice)
        if (notice) changed.add(id)
        break
      }
      case 'turn/start':
        this.turn = (data as { turn: number }).turn
        this.step = 0
        break
      case 'step/start':
        this.step = (data as { step: number }).step
        break
      case 'turn/end':
        this.turnEnds.push(seq)
        break
    }
    return changed
  }

  private pushNode(node: UINode): void {
    this.nodeIndexes.set(node.id, this.nodes.length)
    this.nodes.push(node)
  }

  private record(seq: Seq, ids: Set<string>, turnIds: Set<string>): void {
    const changes: UIProjectionNodeChange[] = []
    for (const id of ids) {
      const index = this.nodeIndexes.get(id)
      const node = index === undefined ? undefined : this.nodes[index]
      if (index !== undefined && node) changes.push({ op: 'upsert', index, node: structuredClone(node) })
    }
    changes.sort((a, b) => (a.op === 'upsert' ? a.index : 0) - (b.op === 'upsert' ? b.index : 0))
    const turnChanges: UIProjectionTurnChange[] = []
    for (const id of turnIds) {
      const index = this.turnsProjection.turns.findIndex((turn) => turn.id === id)
      const turn = index < 0 ? undefined : this.turnsProjection.turns[index]
      if (turn) turnChanges.push({ op: 'upsert', index, turn: structuredClone(turn) })
    }
    turnChanges.sort((a, b) => (a.op === 'upsert' ? a.index : 0) - (b.op === 'upsert' ? b.index : 0))
    const bytes = encoder.encode(JSON.stringify({ seq, changes, turnChanges })).byteLength
    this.journal.push({ seq, changes, turnChanges, bytes })
    this.journalBytes += bytes
    while (
      this.journal.length > this.maxJournalEvents ||
      (this.journalBytes > this.maxJournalBytes && this.journal.length > 0)
    ) {
      const removed = this.journal.shift()
      if (!removed) break
      this.journalBytes -= removed.bytes
      this.journalFloor = removed.seq
    }
  }

  private metadata(): Pick<CoreUITimeline, 'opState' | 'budget'> {
    const op = this.op
    const parked = [...this.state.registers.decisionStates.values()]
      .map((cell) => cell.value)
      .find(
        (value) =>
          value.request.lane === this.lane &&
          ['core/tool-permission', 'core/unknown-outcome', 'core/gate', 'core/budget'].includes(
            value.request.owner,
          ) &&
          value.request.sourcePackage === '@agnes/core' &&
          (!value.result || value.result.reason === 'answered') &&
          !value.invalidation &&
          !value.consumption,
      )
    const opState: CoreUITimeline['opState'] = op
      ? {
          turn: op.meta.turn,
          step: op.step,
          phase: op.control.status === 'cancel_requested' ? 'cancel_requested' : op.phase.kind,
        }
      : op === undefined && this.state.openTurn.has(this.lane)
        ? { turn: this.turn, step: this.step, phase: 'running' }
        : parked?.handle.sessionId
          ? {
              turn: this.turn,
              step: this.step,
              phase: 'parked',
              parked: {
                decisionRef: {
                  id: parked.handle.id,
                  sessionId: parked.handle.sessionId!,
                  revision: parked.revision,
                },
                expiresAt: parked.request.expiresAt ?? '',
              },
            }
          : null
    const budget = this.state.registers.budgetState.get(this.lane)?.value
    return {
      opState,
      ...(budget ? { budget: structuredClone(budget) } : {}),
    }
  }

  private pendingInputs(): NonNullable<UITimeline['pendingInputs']> {
    return (this.state.registers.inbox.get(this.lane)?.value.items ?? [])
      .filter((item) => !(item.origin === 'system' && item.system))
      .map((item) => ({
        itemId: item.itemId,
        preview: clip(text(item.content), 2000),
        ...pendingCommandId(item),
      }))
  }

  private timeline(nodes: UINode[], usage?: UsageView, turns?: UITurn[]): CoreUITimeline {
    const meta = this.metadata()
    return {
      sessionId: this.sessionKey,
      upto: this.upto,
      opState: meta.opState,
      pendingInputs: this.pendingInputs(),
      nodes,
      turns: turns ?? this.turnsProjection.turns.map((turn) => structuredClone(turn)),
      ...(meta.budget ? { budget: meta.budget } : {}),
      ...(usage ? { usage: structuredClone(usage) } : {}),
    }
  }
}

/**
 * Replays the transcript and its status at one ledger cut. Replacements mark when compaction
 * happened; they never hide or repeat the original transcript. The running operation is inferred
 * from the rows alone unless the caller passes `op`, the program counter's live value, which it
 * does only for a cut that is still the head.
 */
export async function projectUI(events: Iterable<Event>, opts: UIOptions): Promise<CoreUITimeline> {
  if (opts.upto !== undefined && (!Number.isSafeInteger(opts.upto) || opts.upto < 0))
    throw new CoreError('E_ENVELOPE', 'UI upper bound must be a nonnegative safe sequence number')
  const prefix = [...events].filter((event) => opts.upto === undefined || event.seq <= opts.upto)
  const cell = new UIProjectionCell(opts.sessionKey, opts.lane ?? 'main')
  if (opts.afterSeq !== undefined) cell.startAfter(opts.afterSeq)
  cell.apply(prefix)
  cell.sealReplay()
  if (opts.op !== undefined) cell.setOp(opts.op)
  return cell.view(opts)
}

/** Marks a cell that does not hold its session's whole history. Not exported from core. */
export function markIncomplete(cell: UIProjectionCell): void {
  markIncompleteImpl(cell)
}
