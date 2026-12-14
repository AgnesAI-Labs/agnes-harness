import { canonicalJson } from '@agnes/core-common/request/hash'
import type { ToolContextDeps } from '@agnes/core-effects/effects/tool-context'
import type { PlanRevision } from '@agnes/extension-api'
import type { PlanItems } from '@agnes/protocol/gen/session-v1'
import type { SessionImpl } from '../../step/session.js'

function goalOf(plan: PlanItems): string {
  return plan?.goal ?? plan?.items.find((item) => item.status === 'doing')?.text ?? plan?.items[0]?.text ?? ''
}

export function currentPlanNote(s: SessionImpl) {
  const cell = s.state.registers.planItems.get(s.lane)
  const plan = cell?.value
  if (!cell || !plan || plan.revoked) return undefined
  const goal = goalOf(plan)
  if (!goal) return undefined
  const items = plan.items.slice(0, 8).map((item) => ({ text: item.text.slice(0, 192), status: item.status }))
  return {
    prefix: 'Current plan',
    text: ` (revision ${cell.seq})`,
    quotedData: JSON.stringify({ goal: goal.slice(0, 2048), items, totalItems: plan.items.length }),
  }
}

/** Revisions share the lane register and ledger sequence numbers used by existing clients. */
export function planPorts(s: SessionImpl): Pick<ToolContextDeps, 'appendPlan' | 'planHistory'> {
  return {
    appendPlan: async (items, change) => {
      const cell = s.state.registers.planItems.get(s.lane)
      const previous = cell?.value
      const goal =
        change?.goal ??
        (change?.revoked ? goalOf(previous ?? null) : previous?.revoked ? undefined : previous?.goal)
      const data = {
        items,
        ...(goal ? { goal } : {}),
        ...(change?.reason ? { reason: change.reason } : {}),
        ...(change?.revoked ? { revoked: true } : {}),
      }
      if (cell && canonicalJson(previous) === canonicalJson(data)) return cell.seq
      return (
        await s.d.log.append([s.ev('plan.items', data, { register: 'plan.items' })], {
          expectedRegisterSeq: { register: 'plan.items', key: s.lane, seq: cell?.seq ?? null },
        })
      ).firstSeq
    },
    planHistory: async (includeActiveItems = false) => {
      const rows = (await s.d.log.scan({ type: 'plan.items', lane: s.lane, order: 'desc', limit: 16 }))
        .filter((row) => row.register === 'plan.items')
        .reverse()
      return rows.map((row, index): PlanRevision => {
        const plan = row.data as PlanItems
        return {
          ...(includeActiveItems && plan && !plan.revoked && index === rows.length - 1
            ? { items: plan.items }
            : {}),
          version: row.seq,
          goal: goalOf(plan),
          status: !plan || plan.revoked ? 'revoked' : index === rows.length - 1 ? 'active' : 'replaced',
          ...(plan?.reason ? { reason: plan.reason } : {}),
        }
      })
    },
  }
}
