import { randomUUID } from 'node:crypto'
import type { UITimeline, UiActionParams, UiActionReceipt, UiSurfaceRecord } from '@agnes/protocol'
import { numberedSurfaceInput, surfaceText } from '@agnes/protocol/intelligent-ui'
import type { Session } from '@agnes/sdk'
import { codeOf } from './busy-input.js'
import type { Component } from './component.js'
import type { Locale } from './locale.js'
import { tt } from './locale-extended.js'
import { pendingSurface } from './surface-prompt.js'
import type { StatusBar } from './views/status-bar.js'

/** What the inbox needs from the app: the current session, the app's state, and its output. */
export interface SurfaceInboxHost {
  session: () => Session
  stopped: () => boolean
  closed: () => boolean
  locale: () => Locale
  statusBar: StatusBar
  /** Anchors a connection-local view beside the projected nodes of one session. */
  appendLocal: (sessionId: string, view: Component) => void
  localCommandView: (command: string, output: string, quiet?: boolean) => Component
  repaint: () => void
  showError: (error: unknown) => void
}

type SurfaceCut = Pick<UITimeline, 'sessionId' | 'generation' | 'upto'>
type SurfaceCommand = Omit<UiActionParams, 'sessionId'>
type SurfacePrompt = { record: UiSurfaceRecord; current: () => boolean }
type SurfaceAttempt = SurfacePrompt & { command: SurfaceCommand; text: string }
type SurfaceFlight = SurfaceAttempt & { awaitingReceipt: boolean }

const answerNotices = {
  en: {
    sending: 'A form answer is still sending. Wait for the result.',
    retry: 'The form answer outcome is unknown. Enter the same answer again to retry.',
    executionUnknown: 'The form answer was received, but its execution outcome is unknown.',
    unavailable: 'Form access is unavailable. Try the form again when access returns.',
  },
  'zh-CN': {
    sending: '表单回答正在发送，请等待结果。',
    retry: '表单回答的结果未知。重新输入完全相同的回答可重试。',
    executionUnknown: '表单回答已受理，执行结果未知。',
    unavailable: '当前无法访问表单，请在恢复访问后重试表单。',
  },
} satisfies Record<Locale, Record<string, string>>

function sameRequest(record: UiSurfaceRecord, next: UiSurfaceRecord): boolean {
  return (
    record.surface.id === next.surface.id &&
    record.surface.revision === next.surface.revision &&
    record.createdSeq === next.createdSeq &&
    record.updatedSeq === next.updatedSeq &&
    record.owner === next.owner &&
    record.lane === next.lane &&
    record.taskId === next.taskId
  )
}

function matchesReceipt(receipt: UiActionReceipt, sessionId: string, command: SurfaceCommand): boolean {
  return (
    receipt.sessionId === sessionId &&
    receipt.commandId === command.commandId &&
    receipt.surfaceId === command.surfaceId &&
    receipt.revision === command.revision &&
    receipt.actionId === command.actionId
  )
}

/** The surfaces of the current session: lists new ones in the timeline and answers the pending one. */
export class SurfaceInbox {
  private prompt: SurfacePrompt | undefined
  private attempt: SurfaceAttempt | undefined
  private sending: SurfaceFlight | undefined
  private unknownExecution: SurfaceAttempt | undefined
  private suspended: { attempt: SurfaceAttempt | undefined } | undefined
  private readonly reads = new Map<Session, { again: boolean; current: () => boolean }>()
  private epoch = 0
  private cut: SurfaceCut | undefined
  private watermark = 0
  private readonly versions = new Map<string, number>()

  constructor(private readonly host: SurfaceInboxHost) {}

  /** An authorized, current form is waiting for an answer. */
  get pending(): boolean {
    return (this.prompt?.current() ?? false) && (this.attempt?.current() ?? true)
  }

  /** Keeps a blocked answer out of the form, the composer history and ordinary prompts. */
  blocks(text: string): boolean {
    const notices = answerNotices[this.host.locale()]
    if (this.pending) {
      if (this.unknownExecution) return this.block(notices.executionUnknown)
      if (this.sending) return this.block(notices.sending)
      if (this.attempt && this.attempt.text !== text) return this.block(notices.retry)
    } else if (this.suspended?.attempt?.text === text && this.suspended.attempt.current()) {
      return this.block(notices.unavailable)
    } else {
      // An unrelated active action can temporarily hide the same open form.
      const held = this.unknownExecution ?? this.attempt
      if (held?.text === text && held.current())
        return this.block(this.unknownExecution ? notices.executionUnknown : notices.sending)
    }
    return false
  }

  private block(message: string): true {
    this.host.statusBar.setNotice(message, 'error')
    this.host.repaint()
    return true
  }

  reset(): void {
    this.invalidate()
    this.cut = undefined
    this.versions.clear()
    this.watermark = 0
  }

  invalidate(): void {
    this.epoch++
    this.attempt = this.sending = this.unknownExecution = undefined
    if (this.takePrompt() || this.suspended) {
      this.host.statusBar.setNotice()
      this.host.repaint()
    }
    this.suspended = undefined
  }

  private takePrompt(): SurfacePrompt | undefined {
    const prompt = this.prompt
    this.prompt = undefined
    return prompt
  }

  private current(session: Session, epoch = this.epoch): boolean {
    return (
      epoch === this.epoch &&
      session === this.host.session() &&
      !session.closed &&
      session.client?.connectionState !== 'reconnecting' &&
      !this.host.stopped() &&
      !this.host.closed()
    )
  }

  private binding(session: Session, openingGeneration?: number): () => boolean {
    const epoch = this.epoch
    const generation = session.generation
    // The first opening may read before the SDK attaches and has a generation of its own.
    return () =>
      this.current(session, epoch) &&
      (session.generation === generation ||
        (generation === 0 && openingGeneration !== undefined && session.generation === openingGeneration))
  }

  async sync(cut?: SurfaceCut): Promise<void> {
    const session = this.host.session()
    if (!this.current(session) || typeof session.uiRead !== 'function') return
    if (cut) {
      if (cut.sessionId !== session.id) return
      if (this.cut && (cut.generation !== this.cut.generation || cut.upto < this.cut.upto)) {
        this.invalidate()
        this.versions.clear()
        this.watermark = 0
      }
      this.cut = { sessionId: cut.sessionId, generation: cut.generation, upto: cut.upto }
    }
    const existing = this.reads.get(session)
    if (existing?.current()) {
      existing.again = true
      return
    }
    await this.read(session, true)
  }

  private async read(session: Session, retrySnapshot: boolean): Promise<void> {
    const host = this.host
    const current = this.binding(session, this.cut?.generation)
    const flight = { again: false, current }
    let cursor: string | undefined
    this.reads.set(session, flight)
    try {
      // The read checks the current UI provider and repairs outstanding receipts.
      const page = await session.uiRead()
      if (!current()) return
      if (page.sessionId !== session.id) throw new Error('Invalid UI surface session')
      if (page.lastSeq < Math.max(this.watermark, this.cut?.upto ?? 0)) {
        flight.again ||= retrySnapshot
        return
      }
      const surfaces = [...page.surfaces]
      const cursors = new Set<string>()
      cursor = page.nextCursor
      while (cursor) {
        if (cursors.has(cursor)) throw new Error('Invalid UI surface cursor')
        cursors.add(cursor)
        const next = await session.uiRead({ cursor })
        if (!current()) return
        if (next.sessionId !== session.id || next.lastSeq !== page.lastSeq)
          throw new Error('Invalid UI surface page')
        surfaces.push(...next.surfaces)
        cursor = next.nextCursor
      }
      if (page.lastSeq < Math.max(this.watermark, this.cut?.upto ?? 0)) {
        flight.again ||= retrySnapshot
        return
      }
      this.watermark = page.lastSeq
      for (const record of surfaces) {
        if (this.versions.get(record.surface.id) === record.updatedSeq) continue
        this.versions.set(record.surface.id, record.updatedSeq)
        host.appendLocal(
          session.id,
          host.localCommandView(
            record.surface.title,
            surfaceText(record.surface) +
              `\n[Open in Web](/?session=${encodeURIComponent(session.id)}&surface=${encodeURIComponent(record.surface.id)})`,
            false,
          ),
        )
      }
      const next = pendingSurface({ ...page, surfaces })
      const previous = this.prompt?.current() ? this.prompt.record : undefined
      const last = this.attempt ?? (this.sending?.awaitingReceipt ? this.sending : undefined)
      // Only the bounded first page contains receipts. Its omission of a command proves nothing.
      const receipt = last?.current()
        ? page.actions.find(
            (action) =>
              action.seq > last.record.updatedSeq &&
              action.seq <= page.lastSeq &&
              matchesReceipt(action, session.id, last.command),
          )
        : undefined
      const sameOpenRequest = (attempt: SurfaceAttempt) =>
        attempt.current() &&
        (next
          ? sameRequest(attempt.record, next)
          : surfaces.some((record) => record.status === 'open' && sameRequest(attempt.record, record)))
      const executionSuperseded = this.unknownExecution && !sameOpenRequest(this.unknownExecution)
      if (executionSuperseded) this.unknownExecution = undefined
      if (receipt?.failure?.outcomeUnknown && last && sameOpenRequest(last)) this.unknownExecution = last
      const retired = last && (receipt !== undefined || !sameOpenRequest(last))
      if (retired) {
        this.attempt = undefined
        this.sending = undefined
      }
      // Fresh answers keep their displayed revision. A superseded retry gives way to the current form.
      const record =
        previous && next?.surface.id === previous.surface.id && !retired && !executionSuperseded
          ? previous
          : next
      this.prompt = record ? { record, current } : undefined
      if (record) {
        const locale = host.locale()
        if (this.unknownExecution) host.statusBar.setNotice(answerNotices[locale].executionUnknown, 'error')
        else if (receipt?.refusal && last && sameRequest(last.record, record))
          host.statusBar.setNotice(receipt.refusal.message, 'error')
        else if (this.sending?.awaitingReceipt) host.statusBar.setNotice(answerNotices[locale].sending)
        else if (this.attempt) host.statusBar.setNotice(answerNotices[locale].retry)
        else host.statusBar.setNotice(tt('app.surfacePrompt', locale))
      } else if (previous || this.suspended) host.statusBar.setNotice()
      this.suspended = undefined
      host.repaint()
    } catch (error) {
      if (!current()) return
      const code = codeOf(error)
      if (cursor && code === 'INVALID_PARAMS' && retrySnapshot) {
        // An expired continuation needs a new first page at a fresh cut.
        flight.again = true
        return
      }
      if (code === 'CAPABILITY_DENIED' || code === 'METHOD_NOT_FOUND') {
        // A denied read suspends input. Only a fresh view of the same request can re-enable a retry.
        const sending = this.sending
        const held = this.attempt ?? this.unknownExecution ?? (sending?.awaitingReceipt ? sending : undefined)
        if (this.takePrompt() || (!this.suspended && (held || sending))) {
          this.suspended = { attempt: held }
          this.block(answerNotices[host.locale()].unavailable)
        }
        if (sending && !sending.awaitingReceipt) this.sending = undefined
        if (code === 'METHOD_NOT_FOUND') this.attempt = undefined
      } else host.showError(error)
    } finally {
      if (this.reads.get(session) === flight) {
        this.reads.delete(session)
        if (flight.again && current()) void this.read(session, false)
      }
    }
  }

  /** Sends `text` as the answer to the pending form. */
  async answer(text: string): Promise<void> {
    const host = this.host
    const session = host.session()
    if (
      !this.prompt ||
      !this.pending ||
      this.sending ||
      this.unknownExecution ||
      (this.attempt && this.attempt.text !== text)
    )
      return
    const current = this.binding(session)
    const { record } = this.prompt
    const command = this.attempt?.command ?? {
      surfaceId: record.surface.id,
      revision: record.surface.revision,
      commandId: randomUUID(),
      ...numberedSurfaceInput(record.surface, text),
    }
    const sending = { command, record, text, current, awaitingReceipt: true }
    this.attempt = this.sending = sending
    const active = () => current() && this.sending === sending
    try {
      let receipt: Awaited<ReturnType<Session['uiAction']>>
      try {
        receipt = await session.uiAction(command)
        if (!matchesReceipt(receipt, session.id, command)) throw new Error('Invalid UI action receipt')
      } catch (error) {
        if (!active()) return
        // Keep the original command id and text if admission might have succeeded.
        const code = codeOf(error)
        if (code && code !== 'UNCERTAIN' && code !== 'OUTCOME_UNKNOWN') this.attempt = undefined
        if (this.prompt) throw error
        return
      }
      if (!active()) return
      sending.awaitingReceipt = false
      this.watermark = Math.max(this.watermark, receipt.seq)
      this.attempt = undefined
      if (receipt.failure?.outcomeUnknown) this.unknownExecution = sending
      const prompt = this.unknownExecution ? this.prompt : this.takePrompt()
      if (!prompt) return
      await this.sync()
      if (!active() || (this.prompt && !sameRequest(record, this.prompt.record))) return
      host.statusBar.setNotice(
        receipt.failure?.outcomeUnknown
          ? answerNotices[host.locale()].executionUnknown
          : (receipt.refusal?.message ?? receipt.failure?.message ?? tt('app.questionSent', host.locale())),
        receipt.status === 'rejected' || receipt.status === 'failed' ? 'error' : 'success',
      )
      host.repaint()
    } finally {
      if (this.sending === sending) this.sending = undefined
    }
  }
}
