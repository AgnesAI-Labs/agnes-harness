import type { Actor } from '@agnes/protocol'
import { parentAgentInput } from '@agnes/protocol/input-author'
import { DELEGATED_TASK_PREAMBLE } from './delegated-task.js'
import type { SessionImpl } from './session.js'
import { childInputActor, isUnattended } from './turn-restore.js'

/**
 * Attributes on the actor of the input that opened the session. Only the backend mints them on a
 * plugin-managed session's first input, a child's first input carries its parent's, and each one
 * only takes capability away.
 */
const HARNESS_KINDS: ReadonlySet<string> = new Set(['context', 'notice', 'task'])

export const OPENING_INPUT_ATTRS = {
  experienceExcluded: { key: 'experience', value: 'excluded' },
  memoryWritesOff: { key: 'memoryWrites', value: 'off' },
} as const

async function openingAttrs(s: SessionImpl): Promise<Record<string, unknown> | undefined> {
  // The harness writes the session context before the first input; the opening input is the first
  // message that is someone's input.
  let fromSeq = 0
  for (;;) {
    const rows = await s.scan({ type: 'user/message', lane: s.lane, fromSeq, limit: 16 })
    const first = rows.find((row) => !HARNESS_KINDS.has((row.data as { kind?: string }).kind ?? ''))
    if (first) return (first.actor as { attrs?: Record<string, unknown> } | undefined)?.attrs
    const last = rows.at(-1)
    if (!last) return undefined
    fromSeq = last.seq + 1
  }
}

export async function openedWith(
  s: SessionImpl,
  attr: (typeof OPENING_INPUT_ATTRS)[keyof typeof OPENING_INPUT_ATTRS],
): Promise<boolean> {
  return (await openingAttrs(s))?.[attr.key] === attr.value
}

/**
 * Whether the session was opened with memory writes off. Every durable memory writer checks it: the
 * memory port a tool call gets, a memory-file approval, a save to the workspace or user memory, and
 * the renewal of a saved entry. Entries kept only in the session's own ledger are not memory writes.
 */
export function memoryWritesOff(s: SessionImpl): Promise<boolean> {
  return openedWith(s, OPENING_INPUT_ATTRS.memoryWritesOff)
}

/**
 * The actor for a child's input. A child whose ledger starts from its parent's history already opens
 * with the parent's first input; a role child starts a fresh ledger, so its input carries every
 * restriction the parent opened with.
 */
type Attendance = NonNullable<import('@agnes/extension-api').ChildTaskRecord['attendance']>

export function delegationAttendance(parent: SessionImpl): Attendance {
  if (!parent.turn || !isUnattended(parent.turn)) return 'attended'
  const mode = childInputActor(parent, parent.d.actor).attrs.unattendedApproval
  return mode === 'refuse' || mode === 'notify' ? mode : 'unattended'
}

export async function childFirstInputActor(
  parent: SessionImpl,
  child: SessionImpl,
  record: Pick<import('@agnes/extension-api').ChildTaskRecord, 'attendance' | 'boundarySeq'>,
): Promise<Actor> {
  const original = child.d.actor
  // The legacy fork boundary can be explicitly selected from an older turn. Without
  // delegation-time policy evidence it cannot authorize an attended child launch.
  const attendance = record.attendance ?? 'refuse'
  const actor = parentAgentInput(
    attendance === 'attended'
      ? original
      : {
          ...original,
          attrs: {
            ...original.attrs,
            interaction: 'unattended',
            ...(attendance === 'unattended' ? {} : { unattendedApproval: attendance }),
          },
        },
  )
  if (child.d.log.parent !== undefined) return actor
  const opened = await openingAttrs(parent)
  let attrs = actor.attrs
  for (const attr of Object.values(OPENING_INPUT_ATTRS))
    if (opened?.[attr.key] === attr.value) attrs = { ...attrs, [attr.key]: attr.value }
  return attrs === actor.attrs ? actor : { ...actor, attrs }
}

export function delegationTrust(parent: SessionImpl, child: SessionImpl) {
  return child.d.roleDelegation?.parentTainted === false && !parent.laneTaint()
    ? {}
    : { origin: 'system' as const, trust: 'untrusted' as const }
}

export async function enqueueDelegatedTask(
  parent: SessionImpl,
  child: SessionImpl,
  record: Pick<import('@agnes/extension-api').ChildTaskRecord, 'attendance' | 'boundarySeq'>,
  body: string,
  withPreamble: boolean,
): Promise<void> {
  await child.enqueue('next-turn', {
    content: withPreamble
      ? [
          { type: 'text', text: DELEGATED_TASK_PREAMBLE },
          { type: 'text', text: body },
        ]
      : [{ type: 'text', text: body }],
    actor: await childFirstInputActor(parent, child, record),
    ...delegationTrust(parent, child),
  })
}
