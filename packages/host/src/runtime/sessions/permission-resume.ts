import type { Kernel } from '@agnes/core'
import { HostError } from '@agnes/host-common/errors'
import { isPermission } from '@agnes/host-common/presets/permission'
import type { EventEnvelope, Inbox } from '@agnes/protocol'
import type { HostSession } from '../lifecycle/host-session.js'

export const permissionAuditTypes = ['x/core/permission-resume', 'x/core/permission-resume-ended']
export function activePermission(row?: EventEnvelope) {
  if (!row) return
  const data = row.data as { receipt?: unknown; to?: unknown } | null
  if (
    row.origin !== 'system' ||
    row.trust !== 'trusted' ||
    !row.ignorable ||
    typeof data?.receipt !== 'string' ||
    !data.receipt
  )
    throw new HostError('E_PRESET_UNSUPPORTED', 'invalid interrupted permission record')
  if (row.type === 'x/core/permission-resume-ended') return
  if (row.type !== 'x/core/permission-resume' || !isPermission(data.to))
    throw new HostError('E_PRESET_UNSUPPORTED', 'invalid interrupted permission record')
  return { receipt: data.receipt, to: data.to }
}
export async function endPermissionResume(session: HostSession, receipt: string) {
  const [latest] = await session.scan({ type: permissionAuditTypes, order: 'desc', limit: 1 })
  if (activePermission(latest)?.receipt !== receipt) return
  await retirePermissionInput(session)
  if (session.op()) {
    await session.resume({ mode: 'close' })
    if (session.op()) await session.step()
    if (session.op()) throw new HostError('E_PRESET_UNSUPPORTED', 'permission turn could not be retired')
  }
  await session.append([session.ev('x/core/permission-resume-ended', { receipt }, { ignorable: true })])
}

/** An interrupted one-turn input must never continue under a later opener's wider policy. */
export async function retirePermissionInput(session: HostSession) {
  if (session.d.log.parent) return
  const inbox = session.latest('inbox') as Inbox | undefined
  if (!session.op() && !inbox?.items.length) return
  const [audit] = await session.scan({ type: permissionAuditTypes, order: 'desc', limit: 1 })
  const data = activePermission(audit)
  if (!data) return
  for (const item of inbox?.items ?? []) {
    if (
      item.commandId === data.receipt ||
      (item.origin === 'system' && (item.kind === 'follow_up' || item.kind === 'task'))
    )
      await session.removeQueuedInput(item.itemId, session.d.actor, data.receipt)
  }
  const op = session.op()
  if (!op) return
  const [trigger] = await session.scan({ fromSeq: op.meta.triggerSeq, toSeq: op.meta.triggerSeq, limit: 1 })
  const claimed = trigger?.data as { commandId?: string; system?: { source?: string } } | undefined
  if (claimed?.commandId !== data.receipt && !claimed?.system)
    throw new HostError('E_PRESET_UNSUPPORTED', 'unrecognized permission-bound operation')
  if (session.preset.permission !== data.to)
    throw new HostError(
      'E_PRESET_UNSUPPORTED',
      'interrupted permission-bound input requires its recorded temporary permission',
    )
  await session.controls.apply('cancel', session.d.actor, data.receipt)
}

export async function auditPermissionResume(
  session: HostSession,
  receipt: string,
  from?: string,
  to?: string,
) {
  if (!from || !to || session.preset.permission !== to || session.permissionContext.policy !== to)
    throw new HostError('E_PRESET_UNSUPPORTED', 'requested permission could not be fitted')
  await session.append([session.ev('x/core/permission-resume', { from, to, receipt }, { ignorable: true })])
}

/** Retain a failed close for retry and never discard a replacement writer. */
export async function releaseAcquiredSession(
  kernel: Kernel,
  session: Awaited<ReturnType<Kernel['session']>>,
) {
  await session.close()
  if (kernel.get(session.key) === session) kernel.sessions.delete(session.key)
}
