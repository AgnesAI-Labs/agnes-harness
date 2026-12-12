import type { CommandJournal, JournalIdentity, JournalResult } from '@agnes/daemon-foundation/local/ports'
import { type Ack, AGNES_ERRORS, attachmentErrorCode, rpcError } from '@agnes/protocol'
import { commandAdmissionId, commandBinding } from './command-binding.js'
import { type CommandQueue, runQueued } from './command-queue.js'

export function submitCommand({
  journal,
  queue,
  identity,
  authKind,
  kind,
  generation,
  payload,
  dispatch,
  recover,
  guard,
}: {
  journal: CommandJournal
  queue: CommandQueue
  identity: JournalIdentity
  authKind: string | undefined
  kind: string
  generation: number | undefined
  payload: Record<string, unknown>
  dispatch: (admissionId: string) => Promise<JournalResult>
  recover: (admissionId: string) => Promise<JournalResult | undefined>
  guard: () => void
}): Promise<Ack> {
  const { sessionId, commandId } = identity
  const inQueue = <T>(work: () => Promise<T>) =>
    runQueued(queue, sessionId, new AbortController().signal, work, guard)
  const channelInput =
    authKind === 'local' &&
    (kind === 'steer' || kind === 'followUp') &&
    /^channel:[a-f0-9]{64}$/u.test(commandId)
  const receiptFor = async (result: JournalResult, replayed: boolean) => {
    await journal.complete(identity, result)
    return { ...result, replayed } as Ack
  }

  const submit = async (): Promise<Ack> => {
    let binding = commandBinding(kind, sessionId, generation, payload)
    let receipt = await journal.begin(identity, binding)
    // Redelivery may choose a different target after the session's busy state changes.
    // The alternate binding still checks the identical payload and generation.
    if (channelInput && receipt.state === 'conflict') {
      binding = commandBinding(kind === 'steer' ? 'followUp' : 'steer', sessionId, generation, payload)
      receipt = await journal.begin(identity, binding)
    }
    if (receipt.state === 'complete') return { ...receipt.result, replayed: true } as Ack
    if (receipt.state === 'conflict') throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
    if (receipt.state === 'corrupt') throw rpcError('INTERNAL_ERROR', { code: 'JOURNAL_CORRUPT' })

    const admissionId = commandAdmissionId(identity, binding)
    if (receipt.state === 'uncertain') {
      guard()
      const recovered =
        kind === 'sendNow' || kind === 'removeQueued'
          ? await inQueue(() => recover(admissionId))
          : await recover(admissionId)
      if (recovered) return receiptFor(recovered, true)
      if (!channelInput) return { replayed: false, status: 'uncertain' }
    }

    let result: JournalResult
    try {
      if (channelInput) guard()
      if (kind === 'compact' && queue.busy(sessionId)) throw rpcError('SESSION_BUSY', { sessionId })
      result = channelInput ? await dispatch(admissionId) : await inQueue(() => dispatch(admissionId))
    } catch (error) {
      // Channel input only commits to the inbox. After an ambiguous worker failure, keep the receipt
      // so the next delivery checks the ledger before attempting to enqueue again.
      const code = (error as { code?: unknown } | undefined)?.code
      if (!channelInput || code === AGNES_ERRORS.SESSION_BUSY || attachmentErrorCode(error))
        await journal.abandon(identity)
      throw error
    }
    return receiptFor(result, false)
  }
  return channelInput ? inQueue(submit) : submit()
}
