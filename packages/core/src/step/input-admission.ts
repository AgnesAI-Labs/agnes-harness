import { CoreError, type Seq } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { Inbox, InboxItem } from '@agnes/core-ledger/reduce/shapes'
import type { Actor, ContentBlock } from '@agnes/protocol'
import { MAX_FRAME_BYTES, validateAgainst } from '@agnes/protocol'
import { SystemInput as SystemInputSchema } from '@agnes/protocol/gen/session-v1'
import { commitSessionAttachments, queuedInputSizeFloor } from '../request/attachment-admission.js'
import { validateQueuedImages } from '../request/user-message-images.js'
import { clearInboxNavigationCardEvents } from './delivery-marker.js'
import { type EnqueueMsg, inboxEvent } from './inbox.js'
import type { SessionImpl, TurnEndReason } from './session.js'
import { inboxOverrideEvents, validateTurnOverrides } from './step-cap.js'

export type FirstInput = { seq: Seq; commandId?: string; pending: boolean }
export type InputAdmissionOptions = {
  dedupeByCommandId?: boolean
  requireFirst?: boolean
  skipIf?: () => boolean | Promise<boolean>
}

export async function firstQueuedInput(session: SessionImpl): Promise<FirstInput | undefined> {
  for await (const page of scanPages(
    (query) => session.scan(query),
    {
      type: 'inbox',
      lane: session.lane,
      toSeq: session.lastSeq,
    },
    16,
  )) {
    for (const row of page) {
      const item = (row.data as Inbox | null)?.items[0]
      if (!item) continue
      const commandId = item.origin === 'system' && item.system ? item.commandId : undefined
      return {
        seq: row.seq,
        ...(commandId ? { commandId } : {}),
        pending:
          (session.latest('inbox') as Inbox | undefined)?.items.some(
            (queued) => queued.itemId === item.itemId,
          ) === true,
      }
    }
  }
  return undefined
}

/** Runs under the existing Core inbox lock; an original durable receipt wins over retries. */
export async function admitQueuedInput(
  session: SessionImpl,
  commandId: string | undefined,
  structured: boolean,
  options: InputAdmissionOptions,
): Promise<Seq | undefined> {
  if (options.requireFirst) {
    if (!structured || !commandId || !session.d.inputAdmission)
      throw new CoreError('E_ENVELOPE', 'first input requires a bound platform command')
    const first = await firstQueuedInput(session)
    if (first?.commandId === commandId) return first.seq
    if (first)
      throw new CoreError('E_RELATION', 'first input already committed', { reason: 'FIRST_INPUT_TAKEN' })
  }
  if (session.d.inputAdmission) await session.d.inputAdmission(commandId, options.requireFirst === true)
  if (options.dedupeByCommandId) {
    if (!commandId) throw new CoreError('E_ENVELOPE', 'input deduplication requires commandId')
    for await (const page of scanPages((query) => session.scan(query), {
      type: 'inbox',
      lane: session.lane,
      toSeq: session.lastSeq,
    })) {
      const original = page.find(
        (row) =>
          row.origin === 'system' &&
          row.trust === 'trusted' &&
          (row.data as Inbox | null)?.items.some((item) => item.commandId === commandId),
      )
      if (original) return original.seq
    }
  }
  return undefined
}

const encoder = new TextEncoder()
const channelCommand = /^channel:[a-f0-9]{64}$/u

export async function admissionHistoryReady(s: SessionImpl) {
  await s.admissionHistoryReady
}

/** Observe the committed inbox under the ledger drain, including direct admissions.
 * Claims, reordering, withdrawal and consumption keep the existing item identity. */
export function observeInputAdmission(s: SessionImpl) {
  const seen = new Set<string>()
  const pending = new Map<string, number>()
  const cut = s.lastSeq
  const publish = (id: string, seq: number) => {
    if (seen.has(id)) return
    seen.add(id)
    s.latestAdmissionSeq = Math.max(s.latestAdmissionSeq, seq)
    s.admittedInputStamp++
    s.contextWriter.revoke()
    for (const wake of s.admissionListeners) wake()
  }
  if (cut > 0) {
    s.restoringAdmissions = true
    const restored = (async () => {
      await s.d.log.fullVerified()
      for await (const page of scanPages((q) => s.d.log.scan(q), {
        type: 'inbox',
        lane: s.lane,
        fromSeq: (s.d.log.parent?.boundarySeq ?? 0) + 1,
        toSeq: cut,
      })) {
        for (const row of page) {
          if (row.origin !== 'system' || row.trust !== 'trusted') continue
          for (const item of (row.data as Inbox | null)?.items ?? []) {
            if (!seen.has(item.itemId)) s.latestAdmissionSeq = Math.max(s.latestAdmissionSeq, row.seq)
            seen.add(item.itemId)
          }
        }
      }
      for (const [id, seq] of pending) publish(id, seq)
      pending.clear()
      s.restoringAdmissions = false
    })()
    s.admissionHistoryReady = restored
    void restored.catch(() => {})
  }
  return s.d.log.observeCommitted(['inbox'], (rows) => {
    for (const row of rows)
      if (row.lane === s.lane && row.origin === 'system' && row.trust === 'trusted')
        for (const item of (row.data as Inbox | null)?.items ?? []) {
          if (!s.restoringAdmissions) publish(item.itemId, row.seq)
          else if (!pending.has(item.itemId)) pending.set(item.itemId, row.seq)
        }
  })
}

export async function enqueueInput(
  s: SessionImpl,
  target: 'next-turn' | 'next-step',
  msg: EnqueueMsg,
  options: InputAdmissionOptions,
): Promise<Seq> {
  let content: ContentBlock[]
  const system = msg.system === undefined ? undefined : structuredClone(msg.system)
  try {
    content = structuredClone(msg.content)
  } catch (error) {
    return Promise.reject(error)
  }
  if (system !== undefined) {
    if (msg.origin !== 'system' || !validateAgainst(SystemInputSchema, system).ok)
      throw new CoreError('E_ENVELOPE', 'structured system input requires platform provenance')
  }
  if (target === 'next-step' || msg.kind === 'steer') await s.controls.require('steer', msg.actor)
  return s.locked(async () => {
    // Backend lifecycle checks must share the inbox writer lock with result collection.
    if (s.closingOrClosed) throw new CoreError('E_CLOSED', 'session closed')
    if (await options.skipIf?.()) return s.lastSeq
    if (s.d.inputAdmission || options.requireFirst || options.dedupeByCommandId) {
      const original = await admitQueuedInput(s, msg.commandId, system !== undefined, options)
      if (original !== undefined) return original
    }
    validateTurnOverrides(msg, target)
    const cur = (s.latest('inbox') as Inbox | undefined) ?? { items: [] }
    const oversized = () =>
      new CoreError(
        'E_ENVELOPE',
        'Queued inputs are too large. Wait for a pending message to finish or remove one before sending more attachments.',
      )
    // String lengths are a conservative UTF-8/JSON lower bound. Refuse a known-oversized
    // inbox before decoding large media or allocating its entire serialized frame.
    if (queuedInputSizeFloor([...cur.items, { content }], MAX_FRAME_BYTES - 4096) > MAX_FRAME_BYTES - 4096)
      throw oversized()
    validateQueuedImages(s, content)
    if (msg.ifEmpty && cur.items.length)
      throw new CoreError('E_RELATION', 'continuation input competed with pending input')
    // Completion and admission share this lock. A late steer has the same next-turn
    // destination as one carried by endTurn; stopped or failed turns stay untouched.
    const op = target === 'next-step' ? s.op() : undefined
    const [end] =
      target === 'next-step' && !op
        ? await s.scan({ type: 'turn/end', order: 'desc', limit: 1, lane: s.lane })
        : []
    const completed = (end?.data as { reason?: TurnEndReason } | undefined)?.reason === 'completed'
    return commitSessionAttachments(s, content, msg.signal, async (content) => {
      const item: InboxItem = {
        itemId: s.d.ids.requestId(),
        target: completed ? 'next-turn' : target,
        content,
        actor: msg.actor,
        enqueuedAt: new Date(s.d.clock()).toISOString(),
        ...(msg.commandId ? { commandId: msg.commandId } : {}),
        ...(msg.admissionId ? { admissionId: msg.admissionId } : {}),
        kind: msg.kind ?? (target === 'next-turn' ? 'prompt' : 'steer'),
        ...(system ? { system } : {}),
        ...(msg.titleLocale ? { titleLocale: msg.titleLocale } : {}),
        trust: msg.origin === 'system' ? 'untrusted' : (msg.trust ?? 'trusted'),
        ...(msg.origin ? { origin: msg.origin } : {}),
      }
      // Admit a channel steer and any older channel follow-ups at the same checkpoint.
      // Keep their identities and kinds so delivery, cancellation and retry still refer to the same inputs.
      const pending =
        op?.control.status === 'running' && channelCommand.test(msg.commandId ?? '')
          ? cur.items.map((queued) =>
              queued.target === 'next-turn' &&
              queued.kind === 'follow_up' &&
              channelCommand.test(queued.commandId ?? '')
                ? { ...queued, target: 'next-step' as const }
                : queued,
            )
          : cur.items
      const nextInbox = inboxEvent(s.lane, s.d.actor, { items: [...pending, item] })
      if (encoder.encode(JSON.stringify(nextInbox)).byteLength > MAX_FRAME_BYTES - 4096) throw oversized()
      // Queuing input is the one write let through while the history is still being verified.
      const r = await s.d.log.append(
        [
          nextInbox,
          ...(item.kind === 'steer'
            ? [s.controls.fact('steer', 'queued', msg.actor, { itemId: item.itemId })]
            : []),
          ...inboxOverrideEvents(s.d.actor, item.itemId, msg, s.d.clock(), s.lane),
        ],
        { beforeFullVerify: 'allow' },
      )
      return r.firstSeq
    })
  })
}

/** Withdraw unclaimed input under the same lock as enqueue and delivery. */
export function removeQueuedInput(
  s: SessionImpl,
  itemId: string,
  by: Actor,
  admissionId: string,
): Promise<Seq> {
  return s.locked(async () => {
    const inbox = (s.latest('inbox') as Inbox | undefined) ?? { items: [] }
    if (!inbox.items.some((item) => item.itemId === itemId)) {
      await s.d.log.append([
        s.controls.fact('steer', 'refused', by, {
          itemId,
          admissionId,
          operation: 'withdraw',
          reason: 'QUEUED_INPUT_GONE',
        }),
      ])
      throw new CoreError('E_RELATION', 'queued input is no longer pending', { itemId })
    }
    const written = await s.d.log.append(
      [
        inboxEvent(s.lane, s.d.actor, {
          items: inbox.items.filter((item) => item.itemId !== itemId),
        }),
        s.ev('x/core/queued-input-removed', { itemId, admissionId, by }, { ignorable: true }),
        s.controls.fact('steer', 'withdrawn', by, { itemId, admissionId }),
        ...(await clearInboxNavigationCardEvents(s, itemId)),
      ],
      { beforeFullVerify: 'allow' },
    )
    return written.firstSeq
  })
}
