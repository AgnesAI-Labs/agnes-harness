import { validateAgainst } from '@agnes/protocol'
import {
  type JsonValue,
  type UiAction,
  UiActionParams,
  UiActionReceipt,
  UiReadResult,
  type UiRowContext,
  type UiSourceStatus,
  type UiSurface,
  UiSurfaceRecord,
  X_AGNES_UI_LIMITS,
} from '@agnes/protocol/gen/intelligent-ui'
import { boundedUiJson, displayableIntelligentSurface, questionForm } from '@agnes/web-ui'
import type { IntelligentUiServer, UiCommandStorage } from './types.js'

export interface UiDraft {
  revision: number
  input: Record<string, JsonValue>
  selection: Record<string, string[]>
  invalid: Set<string>
}
/** Unsent question answers by conversation, kept while another conversation is on the page. */
export type UiUnsentDrafts = Map<string, ReadonlyMap<string, UiDraft>>
export type UiSnapshot = Readonly<{
  surfaces: readonly UiSurfaceRecord[]
  receipts: readonly UiActionReceipt[]
  ready: boolean
  error?: 'ui.unavailable' | 'ui.transport' | 'ui.duplicate' | 'ui.retryRow' | 'ui.actionLimit'
  watermark: number
}>
/** `UiSurfaceRecord.sources` is a patterned record. Its generated Static type is `{}`. */
function typedSources(sources: object | undefined): Readonly<Record<string, UiSourceStatus>> | undefined {
  if (sources === undefined) return undefined
  return sources as Readonly<Record<string, UiSourceStatus>>
}

function formSeed(
  component: UiSurface['components'][number],
  record: UiSurfaceRecord,
): JsonValue | undefined {
  if ('fallback' in component || component.kind !== 'form') return undefined
  const data = record.surface.data[component.dataKey]
  const source = typedSources(record.sources)?.[component.dataKey]
  if (data === undefined || (source && source.status !== 'ready')) return undefined
  if (data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, '$source'))
    return undefined
  return structuredClone(data)
}
function sourceHashes(record: UiSurfaceRecord): Record<string, string> {
  const sources: Record<string, string> = {}
  for (const [key, status] of Object.entries(typedSources(record.sources) ?? {}))
    if (status.status === 'ready' && status.resultHash) sources[key] = status.resultHash
  return sources
}
const active = (receipt: UiActionReceipt) =>
  ['received', 'pending-approval', 'executing'].includes(receipt.status) ||
  receipt.failure?.outcomeUnknown === true
const storageKey = (sessionId: string) => `agnes.ui.commands:${encodeURIComponent(sessionId)}`

/** One session projection for both placements. All authority remains in backend receipts. */
export class IntelligentUiClient {
  private snapshot: UiSnapshot = { surfaces: [], receipts: [], ready: false, watermark: 0 }
  private readonly listeners = new Set<() => void>()
  private readonly drafts = new Map<string, UiDraft>()
  /** Surfaces whose draft holds the user's own input. */
  private readonly edited = new Set<string>()
  private readonly changed = new Set<string>()
  private readonly commands = new Map<string, UiActionParams>()
  private readonly sending = new Set<string>()
  private readonly commandRows = new Map<string, UiRowContext>()
  private readonly retryRows = new Map<string, UiActionReceipt>()
  private readonly recheck = new Set<string>()
  private readonly reviewed = new Set<string>()
  /** Closed surfaces read back by id; the session page lists open surfaces only. */
  private readonly looked = new Map<string, UiSurfaceRecord | null>()
  private readonly confirming = new Map<
    string,
    { action: UiAction; row?: UiRowContext; retryOf?: string; revision: number }
  >()
  private stopListening: (() => void) | undefined
  private disposed = false
  private recovery: Promise<void> | undefined
  private refreshRequested = false
  private lastSeen = 0
  private events: Array<{ seq: number; type: string }> = []
  private version = 0

  constructor(
    readonly sessionId: string,
    private readonly server: IntelligentUiServer,
    private readonly storage?: UiCommandStorage,
    private readonly commandId: () => string = () => crypto.randomUUID(),
    private readonly unsent?: UiUnsentDrafts,
  ) {
    for (const [id, draft] of unsent?.get(sessionId) ?? []) {
      this.drafts.set(id, draft)
      this.edited.add(id)
    }
    // Persist only transport identity, never invent a receipt on reload.
    try {
      const raw: unknown = JSON.parse(storage?.getItem(storageKey(sessionId)) ?? '[]')
      if (Array.isArray(raw) && raw.length <= X_AGNES_UI_LIMITS.pendingCommandsPerSession)
        for (const item of raw) {
          if (!boundedUiJson(item, X_AGNES_UI_LIMITS.actionBytes)) continue
          const parsed = validateAgainst<UiActionParams>(UiActionParams, item)
          if (parsed.ok && parsed.value.sessionId === sessionId) {
            this.commands.set(parsed.value.commandId, parsed.value)
            if (parsed.value.row) this.commandRows.set(parsed.value.commandId, parsed.value.row)
          }
        }
    } catch {
      /* an unavailable browser store does not prevent server recovery */
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  getVersion = (): number => this.version
  getSnapshot = (): UiSnapshot => this.snapshot
  private emit(): void {
    if (this.disposed) return
    this.version++
    for (const listener of this.listeners) listener()
  }
  private persist(): void {
    try {
      if (this.commands.size)
        this.storage?.setItem(storageKey(this.sessionId), JSON.stringify([...this.commands.values()]))
      else this.storage?.removeItem(storageKey(this.sessionId))
    } catch {
      /* same command remains in memory across reconnect */
    }
  }

  async start(): Promise<void> {
    if (this.stopListening || this.disposed) return
    this.stopListening = this.server.listen(
      (event) => {
        if (this.disposed) return
        if (this.recovery) {
          if (this.events.length >= 1024) {
            this.events = []
            this.refreshRequested = true
          }
          this.events.push(event)
          return
        }
        this.observe(event)
      },
      () => {
        void this.refresh()
      },
    )
    await this.refresh(true)
  }

  private observe(event: { seq: number; type: string }): void {
    if (event.seq <= this.lastSeen) return
    const gap = event.seq !== this.lastSeen + 1
    this.lastSeen = event.seq
    if (gap || event.type.startsWith('x/agnes/intelligent-ui/')) void this.refresh()
  }

  /** Snapshot pages use one watermark. Subscribe first, catch up after that sequence, then drain buffered events. */
  refresh(attach = false): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.recovery) {
      this.refreshRequested = true
      return this.recovery
    }
    this.snapshot = { ...this.snapshot, ready: false }
    this.emit()
    const work = Promise.resolve()
      .then(() => this.recover(attach))
      .catch(() => {
        if (!this.disposed) {
          this.snapshot = { ...this.snapshot, ready: false, error: 'ui.unavailable' }
          this.emit()
        }
      })
      .finally(() => {
        this.recovery = undefined
        if (this.disposed) return
        const buffered = this.events.splice(0)
        const again = this.refreshRequested
        this.refreshRequested = false
        for (const event of buffered) this.observe(event)
        if (again && !this.recovery) void this.refresh()
      })
    this.recovery = work
    return work
  }

  private async recover(attach: boolean): Promise<void> {
    // Cursor expiry or a changing watermark starts a new snapshot; bounded attempts fail closed.
    let surfaces: UiSurfaceRecord[] = [],
      receipts: UiActionReceipt[] = [],
      watermark = 0
    let completed = false
    for (let attempt = 0; attempt < 3 && !completed; attempt++) {
      surfaces = []
      receipts = []
      let cursor: string | undefined
      const cursors = new Set<string>()
      try {
        do {
          const page = await this.server.read({
            sessionId: this.sessionId,
            limit: 16,
            ...(cursor ? { cursor } : {}),
          })
          if (this.disposed) return
          if (
            !boundedUiJson(page, X_AGNES_UI_LIMITS.projectionBytes, X_AGNES_UI_LIMITS.jsonDepth + 4) ||
            !validateAgainst<UiReadResult>(UiReadResult, page).ok ||
            page.sessionId !== this.sessionId
          )
            throw new Error('invalid UI projection')
          if (cursor && page.lastSeq !== watermark) throw new Error('UI snapshot changed')
          watermark = page.lastSeq
          if (
            page.surfaces.some(
              (record) =>
                !displayableIntelligentSurface(record.surface, typedSources(record.sources)) ||
                record.createdSeq > record.updatedSeq ||
                record.updatedSeq > watermark,
            ) ||
            page.actions.some((receipt) => !this.validReceipt(receipt) || receipt.seq > watermark)
          )
            throw new Error('UI evidence gap')
          surfaces.push(...page.surfaces)
          for (const receipt of page.actions) {
            const previous = receipts.find((item) => item.commandId === receipt.commandId)
            if (previous && JSON.stringify(previous) !== JSON.stringify(receipt))
              throw new Error('UI receipt changed within snapshot')
            if (!previous) receipts.push(receipt)
          }
          if (
            !boundedUiJson(
              { surfaces, receipts },
              X_AGNES_UI_LIMITS.projectionBytes,
              X_AGNES_UI_LIMITS.jsonDepth + 4,
            )
          )
            throw new Error('UI projection capacity')
          cursor = page.nextCursor
          if (cursor) {
            if (cursors.has(cursor) || cursors.size >= 256) throw new Error('UI cursor cycle')
            cursors.add(cursor)
          }
        } while (cursor)
        completed = true
      } catch (error) {
        if (attempt === 2) throw error
      }
    }
    if (
      surfaces.filter((item) => item.status === 'open').length > 16 ||
      new Set(surfaces.map((item) => item.surface.id)).size !== surfaces.length
    )
      throw new Error('invalid UI surfaces')
    // A display page/cache may omit a durable command. Recover its identity explicitly.
    for (const command of this.commands.values()) {
      if (receipts.some((item) => item.commandId === command.commandId)) continue
      const page = await this.server.read({ sessionId: this.sessionId, commandId: command.commandId })
      if (
        !validateAgainst<UiReadResult>(UiReadResult, page).ok ||
        page.sessionId !== this.sessionId ||
        !boundedUiJson(page, X_AGNES_UI_LIMITS.projectionBytes, X_AGNES_UI_LIMITS.jsonDepth + 4) ||
        page.actions.some(
          (item) =>
            !this.validReceipt(item) || item.commandId !== command.commandId || item.seq > page.lastSeq,
        )
      )
        throw new Error('invalid command recovery')
      // These newer receipts do not advance the surface snapshot/event cursor.
      receipts.push(...page.actions)
    }
    if (this.disposed) return
    if (watermark < this.snapshot.watermark) throw new Error('UI watermark moved backwards')
    for (const record of surfaces) {
      const previous = this.snapshot.surfaces.find((item) => item.surface.id === record.surface.id)
      if (record.status === 'closed') {
        this.confirming.delete(record.surface.id)
        this.drafts.delete(record.surface.id)
        this.edited.delete(record.surface.id)
        this.retryRows.delete(record.surface.id)
      }
      if (
        previous &&
        (previous.owner !== record.owner ||
          previous.taskId !== record.taskId ||
          previous.lane !== record.lane ||
          previous.surface.revision > record.surface.revision ||
          (previous.status === 'closed' && record.status === 'open'))
      )
        throw new Error('UI surface lifecycle gap')
      if (
        (previous && previous.surface.revision !== record.surface.revision) ||
        (this.drafts.has(record.surface.id) &&
          this.drafts.get(record.surface.id)!.revision !== record.surface.revision)
      ) {
        this.changed.add(record.surface.id)
        this.confirming.delete(record.surface.id)
        this.retryRows.delete(record.surface.id)
        this.drafts.delete(record.surface.id)
        this.edited.delete(record.surface.id)
      }
    }
    const latest = new Map<string, UiActionReceipt>()
    for (const receipt of receipts)
      if ((latest.get(receipt.commandId)?.seq ?? 0) < receipt.seq) latest.set(receipt.commandId, receipt)
    // An action response can arrive while an older snapshot is being read. Keep that newer evidence.
    for (const receipt of this.snapshot.receipts)
      if (receipt.seq > watermark && (latest.get(receipt.commandId)?.seq ?? 0) < receipt.seq)
        latest.set(receipt.commandId, receipt)
    // The page lists open surfaces only. One that leaves it was closed: keep its last view, so
    // a card that is still on screen (an answer, a view in its turn) keeps its words.
    for (const previous of this.snapshot.surfaces)
      if (
        !surfaces.some((item) => item.surface.id === previous.surface.id) &&
        !this.looked.get(previous.surface.id)
      )
        this.looked.set(previous.surface.id, { ...previous, status: 'closed' })
    this.snapshot = {
      surfaces: surfaces.sort((a, b) => b.updatedSeq - a.updatedSeq),
      receipts: [...latest.values()].sort((a, b) => a.seq - b.seq),
      ready: true,
      watermark,
    }
    this.lastSeen = watermark
    // Adopted now. Until here a quick switch away must find them again.
    this.unsent?.delete(this.sessionId)
    for (const receipt of latest.values()) this.finishCommand(receipt)
    this.persist()
    if (attach) await this.server.attach(watermark)
    if (this.disposed) return
    this.emit()
  }

  private validReceipt(receipt: UiActionReceipt): boolean {
    if (
      !validateAgainst<UiActionReceipt>(UiActionReceipt, receipt).ok ||
      receipt.sessionId !== this.sessionId
    )
      return false
    if (receipt.status === 'rejected') return !!receipt.refusal && !receipt.failure
    if (receipt.status === 'failed')
      return (
        !!receipt.failure &&
        !receipt.refusal &&
        !(receipt.failure.outcomeUnknown && receipt.failure.retryable)
      )
    if (receipt.failure || receipt.refusal) return false
    if (receipt.status === 'pending-approval') return !!receipt.approvalId && !!receipt.invocationId
    if (receipt.status === 'succeeded')
      return !!receipt.resultSeq && receipt.resultSeq < receipt.seq && !!receipt.invocationId
    return true
  }

  record(id: string): UiSurfaceRecord | undefined {
    return this.snapshot.surfaces.find((item) => item.surface.id === id)
  }
  /** A listed surface, or one already read back by id (for example a closed question). */
  knownRecord(id: string): UiSurfaceRecord | undefined {
    return this.record(id) ?? this.looked.get(id) ?? undefined
  }
  /** Read one surface by id once, open or closed, through the same authenticated ui.read. */
  async lookup(id: string): Promise<void> {
    if (this.disposed || this.record(id) || this.looked.has(id)) return
    this.looked.set(id, null)
    try {
      const page = await this.server.read({ sessionId: this.sessionId, surfaceId: id, limit: 1 })
      const record = page.surfaces[0]
      if (
        this.disposed ||
        !boundedUiJson(page, X_AGNES_UI_LIMITS.projectionBytes, X_AGNES_UI_LIMITS.jsonDepth + 4) ||
        !validateAgainst<UiReadResult>(UiReadResult, page).ok ||
        page.sessionId !== this.sessionId ||
        record?.surface.id !== id ||
        !displayableIntelligentSurface(record.surface, typedSources(record.sources))
      )
        return
      this.looked.set(id, record)
      this.emit()
    } catch {
      /* the answers still show, keyed by question id */
    }
  }
  receipts(id: string): UiActionReceipt[] {
    return this.snapshot.receipts.filter((item) => item.surfaceId === id)
  }
  draft(id: string): UiDraft {
    const record = this.record(id)
    let draft = this.drafts.get(id)
    if (!draft || draft.revision !== record?.surface.revision) {
      const revision = record?.surface.revision ?? 0
      draft = {
        revision,
        input: {},
        selection: {},
        invalid: new Set(),
      }
      if (record)
        for (const component of record.surface.components) {
          const seed = formSeed(component, record)
          if (seed !== undefined) draft.input[component.id] = seed
        }
      // A pending command survives reload with its immutable payload. Show that submitted draft
      // while receipts keep it locked; an older revision must never seed the current form.
      const submitted = this.commandsFor(id)
        .filter((command) => command.revision === revision)
        .at(-1)
      if (record?.status === 'open' && submitted) {
        draft.input = structuredClone(submitted.input)
        draft.selection = structuredClone(submitted.selection)
      }
      this.drafts.set(id, draft)
    }
    return draft
  }
  /** Re-query bound data for one open surface. The stored revision stays the author's. */
  async refreshSource(id: string): Promise<void> {
    const current = this.record(id)
    if (!current || current.status !== 'open' || this.locked(id) || this.disposed) return
    let next: UiSurfaceRecord
    try {
      next = await this.server.refresh({ sessionId: this.sessionId, surfaceId: id })
    } catch {
      return
    }
    if (
      this.disposed ||
      !boundedUiJson(next, X_AGNES_UI_LIMITS.projectionBytes, X_AGNES_UI_LIMITS.jsonDepth + 4) ||
      !validateAgainst<UiSurfaceRecord>(UiSurfaceRecord, next).ok ||
      next.surface.id !== id ||
      next.owner !== current.owner ||
      next.taskId !== current.taskId ||
      next.lane !== current.lane ||
      next.surface.revision !== current.surface.revision ||
      next.status !== 'open' ||
      !displayableIntelligentSurface(next.surface, typedSources(next.sources))
    )
      return
    this.adoptFormDraft(current, next)
    this.snapshot = {
      ...this.snapshot,
      surfaces: this.snapshot.surfaces.map((item) => (item.surface.id === id ? next : item)),
    }
    this.emit()
  }
  locked(id: string): boolean {
    return (
      !this.snapshot.ready ||
      this.record(id)?.status !== 'open' ||
      this.commandsFor(id).length > 0 ||
      this.receipts(id).some(active) ||
      this.recheck.has(id) ||
      this.changed.has(id)
    )
  }
  hasRevisionChange(id: string): boolean {
    return this.changed.has(id)
  }
  needsReview(id: string): boolean {
    return this.recheck.has(id) || this.changed.has(id)
  }
  async review(id: string): Promise<void> {
    await this.refresh()
    if (!this.snapshot.ready) return
    for (const receipt of this.receipts(id))
      if (receipt.refusal?.reason === 'stale' || receipt.refusal?.reason === 'closed')
        this.reviewed.add(receipt.commandId)
    this.recheck.delete(id)
    this.changed.delete(id)
    this.confirming.delete(id)
    this.retryRows.delete(id)
    this.drafts.delete(id)
    this.edited.delete(id)
    this.emit()
  }
  setInput(id: string, componentId: string, value: unknown): void {
    if (this.locked(id)) return
    const draft = this.draft(id)
    if (!boundedUiJson(value, X_AGNES_UI_LIMITS.actionBytes)) {
      draft.invalid.add(`${componentId}:bounds`)
      this.emit()
      return
    }
    draft.invalid.delete(`${componentId}:bounds`)
    draft.input[componentId] = value as JsonValue
    this.edited.add(id)
    this.emit()
  }
  setSelection(id: string, componentId: string, ids: string[]): void {
    if (this.locked(id)) return
    this.draft(id).selection[componentId] = [...ids]
    this.emit()
  }
  setInvalid(id: string, componentId: string, path: string, invalid: boolean): void {
    if (this.disposed) return
    const draft = this.draft(id),
      key = `${componentId}:${path}`
    if (draft.invalid.has(key) === invalid) return
    if (invalid) draft.invalid.add(key)
    else draft.invalid.delete(key)
    this.emit()
  }
  confirmation(id: string) {
    return this.confirming.get(id)
  }
  cancelConfirmation(id: string): void {
    this.confirming.delete(id)
    this.emit()
  }
  retry(receipt: UiActionReceipt): void {
    const id = receipt.surfaceId,
      record = this.record(id)
    if (
      this.locked(id) ||
      receipt.status !== 'failed' ||
      !receipt.failure?.retryable ||
      receipt.failure.outcomeUnknown ||
      !record
    )
      return
    const action = record.surface.actions.find((item) => item.id === receipt.actionId)
    if (!action) return
    const table = record.surface.components.find(
      (item) => !('fallback' in item) && item.kind === 'table' && item.rowActionIds?.includes(action.id),
    )
    let row = this.commandRows.get(receipt.commandId)
    if (table && !row) {
      const selected = this.draft(id).selection[table.id] ?? []
      if (selected.length === 1) row = { tableId: table.id, rowId: selected[0]! }
      else {
        this.retryRows.set(id, receipt)
        this.snapshot = { ...this.snapshot, error: 'ui.retryRow' }
        this.emit()
        return
      }
    }
    this.choose(id, action, row, receipt.commandId)
  }
  choose(id: string, action: UiAction, row?: UiRowContext, retryOf?: string): void {
    if (
      this.locked(id) ||
      this.draft(id).invalid.size ||
      !this.record(id)?.surface.actions.some((item) => item.id === action.id)
    )
      return
    const retryRow = this.retryRows.get(id)
    if (retryRow && retryRow.actionId === action.id && row) retryOf = retryRow.commandId
    this.retryRows.delete(id)
    this.confirming.set(id, {
      action,
      revision: this.record(id)!.surface.revision,
      ...(row ? { row } : {}),
      ...(retryOf ? { retryOf } : {}),
    })
    this.emit()
  }
  async confirm(id: string): Promise<void> {
    const decision = this.confirming.get(id),
      record = this.record(id)
    if (
      !decision ||
      !record ||
      this.locked(id) ||
      decision.revision !== record.surface.revision ||
      this.draft(id).invalid.size
    )
      return
    if (decision.retryOf) {
      const old = this.receipts(id).find((item) => item.commandId === decision.retryOf)
      if (old?.status !== 'failed' || !old.failure?.retryable || old.failure.outcomeUnknown) return
    }
    const draft = this.draft(id)
    const sources = sourceHashes(record)
    const params: UiActionParams = {
      sessionId: this.sessionId,
      surfaceId: id,
      revision: record.surface.revision,
      actionId: decision.action.id,
      commandId: this.commandId(),
      input: structuredClone(draft.input),
      selection: structuredClone(draft.selection),
      ...(Object.keys(sources).length ? { sources } : {}),
      ...(decision.row
        ? {
            row: decision.row,
            selection: { ...draft.selection, [decision.row.tableId]: [decision.row.rowId] },
          }
        : {}),
      ...(decision.action.confirm ? { confirmed: true } : {}),
      ...(decision.retryOf ? { retryOf: decision.retryOf } : {}),
    }
    if (!boundedUiJson(params, X_AGNES_UI_LIMITS.actionBytes)) {
      this.snapshot = { ...this.snapshot, error: 'ui.actionLimit' }
      this.emit()
      return
    }
    this.confirming.delete(id)
    this.commands.set(params.commandId, params)
    if (params.row) {
      this.commandRows.set(params.commandId, params.row)
      if (this.commandRows.size > 64) this.commandRows.delete(this.commandRows.keys().next().value!)
    }
    this.persist()
    this.emit()
    await this.send(params)
  }
  private commandsFor(id: string) {
    return [...this.commands.values()].filter((item) => item.surfaceId === id)
  }
  pendingCommands(id: string): readonly UiActionParams[] {
    return this.commandsFor(id)
  }
  async resend(id: string): Promise<void> {
    await this.refresh()
    if (!this.snapshot.ready) return
    for (const params of this.commandsFor(id)) {
      if (this.snapshot.receipts.some((item) => item.commandId === params.commandId)) continue
      await this.send(params)
    }
  }
  private async send(params: UiActionParams): Promise<void> {
    if (this.disposed || this.sending.has(params.commandId)) return
    this.sending.add(params.commandId)
    try {
      const receipt = await this.server.action(params)
      if (this.disposed) return
      if (
        !this.validReceipt(receipt) ||
        receipt.commandId !== params.commandId ||
        receipt.surfaceId !== params.surfaceId ||
        receipt.actionId !== params.actionId ||
        receipt.revision !== params.revision
      )
        throw new Error('invalid action receipt')
      const old = this.snapshot.receipts.find((item) => item.commandId === receipt.commandId)
      const { error: _error, ...previous } = this.snapshot
      this.snapshot = {
        ...previous,
        receipts:
          old && old.seq > receipt.seq
            ? this.snapshot.receipts
            : [...this.snapshot.receipts.filter((item) => item.commandId !== receipt.commandId), receipt],
      }
      this.finishCommand(receipt)
      this.persist()
      this.emit()
      if (receipt.refusal?.reason === 'stale' || receipt.refusal?.reason === 'closed') await this.refresh()
    } catch (error) {
      if (this.disposed) return
      const conflict =
        error &&
        typeof error === 'object' &&
        'data' in error &&
        JSON.stringify(error.data).includes('UI_COMMAND_CONFLICT')
      this.snapshot = { ...this.snapshot, error: conflict ? 'ui.duplicate' : 'ui.transport' }
      this.emit()
      // Keep the immutable request locked; reconnect/recovery cannot turn ambiguity into safe retry.
    } finally {
      this.sending.delete(params.commandId)
    }
  }
  private adoptFormDraft(previous: UiSurfaceRecord, next: UiSurfaceRecord): void {
    const draft = this.drafts.get(next.surface.id)
    if (!draft || draft.revision !== next.surface.revision) return
    for (const component of next.surface.components) {
      if ('fallback' in component || component.kind !== 'form') continue
      const held = draft.input[component.id]
      const before = previous.surface.data[component.dataKey]
      const untouched = held === undefined || JSON.stringify(held) === JSON.stringify(before)
      if (!untouched) continue
      const seed = formSeed(component, next)
      if (seed === undefined) delete draft.input[component.id]
      else draft.input[component.id] = seed
    }
  }
  private finishCommand(receipt: UiActionReceipt): void {
    if (
      !this.reviewed.has(receipt.commandId) &&
      receipt.status === 'rejected' &&
      (receipt.refusal?.reason === 'stale' || receipt.refusal?.reason === 'closed')
    )
      this.recheck.add(receipt.surfaceId)
    if (!active(receipt)) this.commands.delete(receipt.commandId)
  }
  dispose(): void {
    const unsent = new Map<string, UiDraft>()
    for (const [id, draft] of this.drafts) {
      const record = this.edited.has(id) ? this.record(id) : undefined
      // Only questions: other forms can follow live data, which an old draft would hide.
      if (record?.status === 'open' && questionForm(record.surface))
        unsent.set(id, { ...draft, invalid: new Set() })
    }
    if (unsent.size) this.unsent?.set(this.sessionId, unsent)
    this.disposed = true
    this.stopListening?.()
    this.stopListening = undefined
    this.listeners.clear()
    this.confirming.clear()
    this.drafts.clear()
    this.commandRows.clear()
    this.retryRows.clear()
  }
}
