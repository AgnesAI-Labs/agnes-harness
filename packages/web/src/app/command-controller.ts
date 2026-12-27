import type { ContentBlock } from '@agnes/protocol'
import type { SessionControlStateResult } from '@agnes/protocol/gen/agnes-v1'
import type { Session } from '@agnes/sdk/browser'
import type { ComposerChildControlOutcome } from '@agnes/web-units/shell'
import type { AppSessionContext } from '../app.js'
import { showCommandFeedback } from './command-feedback.js'
import type { SessionBinding } from './session-owner.js'
import { parseSideQuestion } from './side-question.js'

export type ApplySessionControls = (options?: { render?: boolean }) => Promise<void>

function storeReturn(key: string, value: string): boolean {
  try {
    sessionStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

const POLLABLE_CHILD_STATUSES = new Set(['starting', 'running', 'waiting_approval', 'disconnected'])

type ChildControlAction = 'stop' | 'continue' | 'pause' | 'resume' | 'close' | 'retain' | 'recap'

type RefreshSlot = {
  readonly binding: SessionBinding
  readonly session: Session
  seq: number
  inFlight?: { promise: Promise<void> } | undefined
  trailing?:
    | {
        promise: Promise<void>
        resolve: () => void
        reject: (error: unknown) => void
      }
    | undefined
}

function createChildCommandId(): string {
  return typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `child-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function childActionAvailable(
  child: NonNullable<SessionControlStateResult['children']>[number],
  action: ChildControlAction,
): boolean {
  if (action === 'recap') return child.providerId === 'in-process'
  if (action === 'resume') return child.status === 'paused' && Boolean(child.controls.resume)
  return Boolean(child.controls[action])
}

export type ChildControlPollerOptions = {
  intervalMs?: number
  isVisible: () => boolean
  onVisible: (handler: () => void) => () => void
  onFocus: (handler: () => void) => () => void
}

export function createCommandController(
  context: Pick<
    AppSessionContext,
    | 'submissions'
    | 'composerDraftKey'
    | 'client'
    | 'composerRuntime'
    | 'configured'
    | 'connected'
    | 'controlsHistory'
    | 'current'
    | 'live'
    | 'notice'
    | 'permissionChangePending'
    | 'permissionConnectionEpoch'
    | 'permissionRefreshPending'
    | 'projection'
    | 'recoveredReturns'
    | 'render'
    | 'renderControls'
    | 'run'
    | 'selectedModelAvailable'
    | 'sessionBinding'
    | 'sessionControls'
    | 'sessionPending'
    | 'sessionYoloEnabled'
    | 'showError'
    | 'stopAfterSeq'
    | 'stopping'
    | 't'
  >,
) {
  let stopRequest = 0
  const refreshSlots = new Map<SessionBinding, RefreshSlot>()
  const pendingChildCommands = new Map<
    string,
    {
      binding: SessionBinding
      sessionId: string
      childId: string
      action: ChildControlAction
      text: string | undefined
      commandId: string
    }
  >()
  let armChildPoller: ((session?: Session) => void) | undefined

  function handleComposerCancel(): void {
    requestStop(false)
  }

  function requestStop(force: boolean): void {
    context.run(async () => {
      const session = context.current
      if (!session || context.sessionPending || context.stopping) return
      const epoch = context.sessionBinding.capture()
      const request = ++stopRequest
      const current = () => context.sessionBinding.isCurrent(epoch, session) && request === stopRequest
      context.stopping = true
      context.stopAfterSeq = context.projection?.upto ?? 0
      context.render()
      let timer: ReturnType<typeof setTimeout> | undefined
      let poll: ReturnType<typeof setTimeout> | undefined
      let wake: (() => void) | undefined
      let finished = false
      const directStop = async () => {
        await context.client.notify('session/cancel', { sessionId: session.id })
        let afterSeq = context.stopAfterSeq
        while (!finished) {
          const state = await context.client.call<SessionControlStateResult>(
            '_agnes/v1/session.controls',
            { sessionId: session.id, afterSeq },
            { timeoutMs: 1000 },
          )
          if (state.facts?.some((fact) => fact.action === 'cancel' && fact.outcome === 'applied')) return
          afterSeq = state.factsThrough ?? afterSeq
          if (!finished && !state.factsMore)
            await new Promise<void>((resolve) => {
              wake = resolve
              poll = setTimeout(resolve, 100)
            })
        }
      }
      try {
        await Promise.race([
          // The direct, owner-checked control bypasses an unresolved durable command receipt.
          force ? directStop() : session.cancel(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('stop confirmation timeout')), 10_000)
          }),
        ])
        if (current()) {
          context.notice.setText('')
          context.live?.refresh()
          void refreshSessionControls(session).catch(context.showError)
        }
      } catch {
        if (!current() || context.sessionPending) return
        context.notice.setText(context.t('app.stop.unconfirmed'))
        context.notice.setKind('warning')
        context.notice.offerMany([
          { label: context.t('app.stop.retry'), run: () => current() && requestStop(false) },
          { label: context.t('app.stop.force'), run: () => current() && requestStop(true) },
        ])
      } finally {
        finished = true
        if (timer !== undefined) clearTimeout(timer)
        if (poll !== undefined) clearTimeout(poll)
        wake?.()
        // A successful cancel also covers an already parked/ended turn. No newer turn/end is owed.
        if (current()) {
          context.stopping = false
          context.render()
        }
      }
    })
  }

  function handleQueuedAction(itemId: string, kind: 'sendNow' | 'removeQueued' | 'promote'): void {
    const session = context.current
    if (
      !session ||
      !context.connected ||
      (kind === 'sendNow' && (!context.configured || !context.selectedModelAvailable())) ||
      context.sessionPending ||
      context.stopping ||
      (kind === 'sendNow' &&
        (context.permissionChangePending ||
          context.permissionRefreshPending ||
          context.sessionYoloEnabled === undefined)) ||
      context.submissions.queueAction?.pending ||
      context.projection?.sessionId !== session.id ||
      !context.projection.pendingInputs?.some((item) => item.itemId === itemId)
    )
      return
    const action = context.submissions.beginQueue({ itemId, kind })
    if (!action) return
    context.renderControls()
    const work = async () => {
      const held = await session.pendingCommands()
      if (
        held.some(
          (command) => (command.params as { payload?: { itemId?: string } }).payload?.itemId === itemId,
        )
      ) {
        await showCommandFeedback(context, session)
        return
      }
      return kind === 'sendNow'
        ? session.interrupt(itemId)
        : kind === 'promote'
          ? session.promoteQueued(itemId)
          : session.removeQueued(itemId)
    }
    void action
      .run(async () => {
        await work()
      })
      .then(() => {
        if (context.submissions.isCurrent(action)) {
          context.live?.refresh()
          void refreshSessionControls(session).catch(context.showError)
        }
      })
      .catch((error: unknown) => {
        const failure = error as { data?: { code?: unknown } }
        action.presentError(
          failure?.data?.code === 'QUEUED_INPUT_GONE'
            ? context.t('composer.queue.gone')
            : error instanceof Error
              ? error.message
              : String(error),
        )
        if (context.submissions.isCurrent(action)) {
          context.live?.refresh()
          void refreshSessionControls(session).catch(context.showError)
        }
      })
      .finally(() => {
        if (context.submissions.isCurrent(action)) context.renderControls()
      })
  }

  function settleStaleRefreshes(): void {
    for (const [binding, slot] of refreshSlots) {
      if (context.sessionBinding.isCurrent(binding, slot.session)) continue
      if (slot.trailing) {
        const trailing = slot.trailing
        slot.trailing = undefined
        trailing.resolve()
      }
      if (!slot.inFlight) refreshSlots.delete(binding)
    }
  }

  function refreshSlotFor(binding: SessionBinding, session: Session): RefreshSlot | undefined {
    settleStaleRefreshes()
    if (!context.sessionBinding.isCurrent(binding, session)) return undefined
    let slot = refreshSlots.get(binding)
    if (!slot || slot.session !== session) {
      if (slot?.trailing) {
        const trailing = slot.trailing
        slot.trailing = undefined
        trailing.resolve()
      }
      slot = { binding, session, seq: 0 }
      refreshSlots.set(binding, slot)
    }
    return slot
  }

  function runSingleRefresh(slot: RefreshSlot): Promise<void> {
    const promise = (async () => {
      await (await readSessionControls(slot.session))()
    })()
    const entry = { promise }
    slot.inFlight = entry
    const onSettled = () => {
      if (slot.inFlight === entry) slot.inFlight = undefined
      settleStaleRefreshes()
      if (slot.trailing) {
        const next = slot.trailing
        slot.trailing = undefined
        if (!context.sessionBinding.isCurrent(slot.binding, slot.session)) {
          next.resolve()
          refreshSlots.delete(slot.binding)
          return
        }
        void runSingleRefresh(slot).then(next.resolve, next.reject)
      } else if (!slot.inFlight && !context.sessionBinding.isCurrent(slot.binding, slot.session)) {
        refreshSlots.delete(slot.binding)
      }
    }
    promise.then(onSettled, onSettled)
    return promise
  }

  /**
   * Single-flight per session binding: concurrent refreshes for the same binding coalesce into at most
   * one trailing read after the in-flight read settles, so slow reads are never starved by overlap and
   * switching sessions resolves stale trailing waits without touching the newly selected session.
   */
  function refreshSessionControls(session: Session): Promise<void> {
    const binding = context.sessionBinding.capture()
    const slot = refreshSlotFor(binding, session)
    if (!slot) return Promise.resolve()
    if (slot.inFlight) {
      if (slot.trailing) return slot.trailing.promise
      let resolve!: () => void
      let reject!: (error: unknown) => void
      const promise = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      slot.trailing = { promise, resolve, reject }
      return promise
    }
    return runSingleRefresh(slot)
  }

  /**
   * Reads the controls now; the returned step applies them unless superseded in the meantime. A caller
   * that renders right after applying can leave the render to itself.
   */
  async function readSessionControls(session: Session): Promise<ApplySessionControls> {
    const binding = context.sessionBinding.capture()
    const slot = refreshSlotFor(binding, session)
    if (!slot) return async () => {}
    const request = ++slot.seq
    const connection = context.permissionConnectionEpoch
    const bound = () =>
      context.sessionBinding.isCurrent(binding, session) && connection === context.permissionConnectionEpoch
    const current = () => bound() && request === slot.seq
    const history = context.controlsHistory.get(session.id) ?? { through: 0, facts: [] }
    let through = history.through
    const facts = [...history.facts]
    let value: SessionControlStateResult
    do {
      value = await session.controls({ afterSeq: through })
      if (!current()) return async () => {}
      facts.push(...(value.facts ?? []))
      through = value.factsThrough ?? through
    } while (value.factsMore)
    const state = { ...value, facts }
    context.controlsHistory.set(session.id, { through, facts })
    return async (options) => {
      if (current()) await applySessionControls(session, state, bound, options?.render ?? true)
    }
  }

  function pruneStaleChildCommands(binding: SessionBinding): void {
    for (const [key, entry] of pendingChildCommands) {
      if (entry.binding !== binding) pendingChildCommands.delete(key)
    }
  }

  function pruneResolvedChildCommands(session: Session, value: SessionControlStateResult): void {
    if (!value.children) return
    const children = new Map(value.children.map((child) => [child.id, child]))
    for (const [key, entry] of pendingChildCommands) {
      if (entry.sessionId !== session.id) continue
      const child = children.get(entry.childId)
      if (
        !child ||
        !childActionAvailable(child, entry.action) ||
        !context.sessionBinding.isCurrent(entry.binding, session)
      )
        pendingChildCommands.delete(key)
    }
  }

  let deferredReturns: (() => void) | undefined
  const memoryOnlyReturns = new Set<string>()

  function restoreReturns(session: Session, value: SessionControlStateResult, current: () => boolean): void {
    deferredReturns = undefined
    if (!current() || !context.connected || context.sessionControls?.value !== value) return
    const composer = context.composerRuntime
    let persist = true
    for (const fact of value.facts ?? []) {
      if (fact.action !== 'cancel' || fact.outcome !== 'requested') continue
      const key = `agnes-return:${session.id}:${fact.seq}`
      if (context.recoveredReturns.has(key)) {
        if (persist && memoryOnlyReturns.has(key)) {
          try {
            if (sessionStorage.getItem(key) === 'sent') memoryOnlyReturns.delete(key)
            else persist = false
          } catch {
            persist = false
          }
        }
        continue
      }
      const returned = (fact.details as { returned?: Array<{ content: ContentBlock[] }> })?.returned
      if (!returned?.length) continue
      const previous = composer.getDraft()
      if (parseSideQuestion(previous) !== undefined) {
        deferredReturns = () => restoreReturns(session, value, current)
        return
      }
      let marker: string | null
      try {
        marker = sessionStorage.getItem(key)
      } catch {
        // This could already be sent. Retry the cached suffix in order on the next refresh.
        return
      }
      if (marker === 'sent') continue
      const blocks = returned.flatMap((item) => item.content)
      const text = blocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      const draft = !marker && text ? [previous, text].filter(Boolean).join('\n') : undefined
      if (draft !== undefined) composer.setDraft(draft)
      const attachments = blocks.filter((block) => block.type === 'image' || block.type === 'file')
      if (attachments.length)
        composer.restoreAttachmentBlocks([...composer.getAttachmentBlocks(), ...attachments])
      context.recoveredReturns.add(key)
      if (marker === 'pending') continue
      // Later snapshots, even on another refresh, would include the unmarked text.
      if (persist) {
        if (draft !== undefined && !storeReturn(context.composerDraftKey, draft)) persist = false
        else if (!storeReturn(key, 'pending') && draft !== undefined) {
          storeReturn(context.composerDraftKey, previous)
          persist = false
        }
      }
      if (!persist && draft !== undefined) memoryOnlyReturns.add(key)
    }
  }

  async function applySessionControls(
    session: Session,
    value: SessionControlStateResult,
    bound: () => boolean,
    render: boolean,
  ): Promise<void> {
    context.sessionControls = { sessionId: session.id, value }
    pruneResolvedChildCommands(session, value)
    // A failed later read does not supersede the applied facts.
    restoreReturns(
      session,
      value,
      () => bound() && context.controlsHistory.get(session.id)?.facts === value.facts,
    )
    if (render) context.render()
    if (hasPollableChildren(session, { allowPending: true })) armChildPoller?.(session)
    await showCommandFeedback(context, session)
  }

  function hasPollableChildren(
    session: Session | undefined = context.current,
    options?: { allowPending?: boolean },
  ): boolean {
    if (!context.connected || !session) return false
    if (!options?.allowPending && context.sessionPending) return false
    if (context.sessionControls?.sessionId !== session.id) return false
    return (
      context.sessionControls.value.children?.some((child) => POLLABLE_CHILD_STATUSES.has(child.status)) ??
      false
    )
  }

  /**
   * Serial, visibility-aware polling for active child tasks: waits for the previous read to finish
   * before scheduling the next interval, pauses when hidden, and catches up on tab return.
   */
  function startChildControlPolling(options: ChildControlPollerOptions): () => void {
    const intervalMs = options.intervalMs ?? 1500
    let stopped = false
    let pollingBinding: SessionBinding | undefined
    let catchUp = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const isPollingCurrent = () =>
      pollingBinding !== undefined && context.sessionBinding.isCurrent(pollingBinding)
    const schedule = (delay: number, session: Session | undefined = context.current) => {
      if (stopped || timer !== undefined || isPollingCurrent() || !options.isVisible()) return
      if (!hasPollableChildren(session, { allowPending: true })) return
      timer = setTimeout(() => {
        timer = undefined
        void tick()
      }, delay)
    }
    const tick = async (): Promise<void> => {
      if (stopped || !options.isVisible()) return
      const session = context.current
      if (!session || !hasPollableChildren(session, { allowPending: true })) return
      if (context.sessionPending) {
        schedule(intervalMs, session)
        return
      }
      if (isPollingCurrent()) {
        catchUp = true
        return
      }
      const binding = context.sessionBinding.capture()
      pollingBinding = binding
      catchUp = false
      try {
        const slot = refreshSlotFor(binding, session)
        if (slot?.inFlight) await slot.inFlight.promise
        else await refreshSessionControls(session)
      } catch (error) {
        if (!stopped && options.isVisible() && context.sessionBinding.isCurrent(binding, session))
          context.showError(error)
      } finally {
        if (pollingBinding === binding) pollingBinding = undefined
        if (!stopped && options.isVisible() && hasPollableChildren(context.current, { allowPending: true })) {
          if (catchUp && context.sessionBinding.isCurrent(binding, session)) {
            catchUp = false
            void tick()
          } else schedule(intervalMs)
        }
      }
    }
    const wake = () => {
      if (stopped || !options.isVisible()) return
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (hasPollableChildren()) void tick()
    }
    armChildPoller = (session) => schedule(intervalMs, session ?? context.current)
    const stopVisible = options.onVisible(wake)
    const stopFocus = options.onFocus(wake)
    schedule(intervalMs)
    return () => {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      armChildPoller = undefined
      stopVisible()
      stopFocus()
    }
  }

  async function handleChildControl(
    id: string,
    action: ChildControlAction,
    text?: string,
    options?: { readonly commandId?: string },
  ): Promise<void | ComposerChildControlOutcome> {
    const session = context.current
    if (!session || context.sessionPending || !context.connected)
      throw new Error(context.t('composer.child.unavailable'))
    const binding = context.sessionBinding.capture()
    pruneStaleChildCommands(binding)
    const key = `${session.id}\0${id}\0${action}`
    const existing = pendingChildCommands.get(key)
    let commandId: string
    if (existing && existing.binding === binding && existing.text === text) {
      commandId = existing.commandId
    } else {
      commandId = options?.commandId ?? createChildCommandId()
      pendingChildCommands.set(key, {
        binding,
        sessionId: session.id,
        childId: id,
        action,
        text,
        commandId,
      })
    }
    try {
      if (action === 'recap')
        await session.followUp(context.t('composer.child.recapPrompt', { id }), { commandId })
      else
        await session.control(`child-${action}`, {
          childId: id,
          ...(text === undefined ? {} : { text }),
          commandId,
        })
    } catch (error) {
      if (context.sessionBinding.isCurrent(binding, session))
        void showCommandFeedback(context, session).catch(() => undefined)
      throw error
    }
    if (pendingChildCommands.get(key)?.commandId === commandId) pendingChildCommands.delete(key)
    // The write succeeded. Refresh errors must not masquerade as a failed write or trigger a duplicate send.
    if (!context.sessionBinding.isCurrent(binding, session)) return
    context.live?.refresh()
    try {
      await refreshSessionControls(session)
    } catch (error) {
      if (!context.sessionBinding.isCurrent(binding, session)) return
      const retryRefresh = async () => {
        if (!context.sessionBinding.isCurrent(binding, session)) return
        await refreshSessionControls(session)
        if (context.sessionBinding.isCurrent(binding, session)) context.notice.setText('')
      }
      context.notice.setText(context.t('composer.child.refreshFailed'))
      context.notice.setKind('warning')
      context.notice.offer?.({
        label: context.t('composer.child.refreshRetry'),
        run: () => {
          void retryRefresh().catch(() => {
            if (context.sessionBinding.isCurrent(binding, session)) {
              context.notice.setText(context.t('composer.child.refreshFailed'))
              context.notice.setKind('warning')
            }
          })
        },
      })
      return {
        refreshFailed: error instanceof Error ? error.message : String(error),
        retryRefresh,
      }
    }
  }

  function handlePauseResume(): void {
    context.run(async () => {
      const session = context.current
      if (
        !session ||
        context.sessionPending ||
        context.submissions.controlPending ||
        context.sessionControls?.sessionId !== session.id
      )
        return
      const action = context.submissions.beginControl()
      if (!action) return
      context.renderControls()
      try {
        const kind = context.sessionControls.value.paused ? 'resume' : 'pause'
        await action.run(async () => {
          await session.control(kind)
          await refreshSessionControls(session)
          if (context.submissions.isCurrent(action)) context.live?.refresh()
        })
      } finally {
        if (context.submissions.isCurrent(action)) context.renderControls()
      }
    })
  }

  async function handleEditQueued(itemId: string, text: string): Promise<void> {
    const session = context.current
    if (!session || context.sessionPending || !context.connected) return
    // Preserve attachments and edit the complete text, including content beyond the preview limit.
    const state = await session.controls()
    const item = state.pending.find((candidate) => candidate.itemId === itemId)
    if (!item) throw new Error(context.t('composer.queue.gone'))
    await session.editQueued(itemId, [
      { type: 'text', text },
      ...item.content.filter((block) => block.type !== 'text'),
    ])
    await refreshSessionControls(session)
    context.live?.refresh()
  }

  return {
    handleComposerCancel,
    handleQueuedAction,
    refreshSessionControls,
    readSessionControls,
    resumeDeferredReturns: () => deferredReturns?.(),
    startChildControlPolling,
    handleChildControl,
    handlePauseResume,
    handleEditQueued,
  }
}
