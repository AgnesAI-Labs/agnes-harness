import type { DecisionSnapshot, UINode } from '@agnes/protocol'
import type { Translate } from '@agnes/web-conversation/presentation'
import { isRetiredDecision } from '@agnes/web-ui'

export type ApprovalNode = Extract<UINode, { kind: 'approval' }>

const options = {
  'allowed-once': 'allow_once',
  'allowed-session': 'allow_always',
  'allowed-permanent': 'allow_permanent',
  rejected: 'reject_once',
} as const

/** Retirement follows the decision identity across revisions, answers and consumption. */
export function lookupApproval(
  decisions: readonly DecisionSnapshot[],
  ref: NonNullable<ApprovalNode['decisionRef']>,
): ApprovalNode | 'retired' | undefined {
  const matching = decisions.filter(
    ({ handle }) => handle.sessionId === ref.sessionId && handle.id === ref.id,
  )
  if (matching.some(({ request }) => isRetiredDecision(request) || isRetiredDecision(request.spec)))
    return 'retired'
  const current = matching.filter((item) => !item.invalidation && !item.consumption)
  // Only a pending request at this exact revision can be answered. A later answer is read-only.
  const value =
    current.find((item) => item.revision === ref.revision && !item.result) ??
    current.find((item) => item.result?.reason === 'answered')
  if (!value?.request.spec.options.every((option) => Object.hasOwn(options, option))) return
  return approvalNode(value, ref, value.result ? 'decided' : 'pending')
}

/** Core's command-prefix offer, as recorded in the decision subject; absent when malformed. */
function offeredPrefix(value: unknown): Pick<ApprovalNode, 'prefixGrant'> {
  const offer = value as { tokens?: unknown; scope?: unknown; runsProjectCode?: unknown } | null
  const tokens = offer?.tokens
  return Array.isArray(tokens) &&
    tokens.length >= 1 &&
    tokens.length <= 2 &&
    tokens.every((token) => typeof token === 'string' && token.length > 0) &&
    typeof offer?.scope === 'string' &&
    offer.scope.startsWith('shell:prefix:')
    ? {
        prefixGrant: {
          tokens: tokens as string[],
          scope: offer.scope,
          ...(offer.runsProjectCode === true ? { runsProjectCode: true } : {}),
        },
      }
    : {}
}

function approvalNode(
  value: DecisionSnapshot,
  ref: NonNullable<ApprovalNode['decisionRef']>,
  state: 'pending' | 'decided',
): ApprovalNode {
  const { spec, expiresAt } = value.request
  const subject =
    spec.subject !== null && typeof spec.subject === 'object' && !Array.isArray(spec.subject)
      ? spec.subject
      : undefined
  const risk = subject?.risk
  const rewrite = subject?.rewrite
  return {
    kind: 'approval',
    id: ref.id,
    purpose: spec.purpose,
    category: value.request.category ?? 'question',
    seq: 0,
    state,
    decisionRef: ref,
    summary: spec.prompt,
    ...(spec.presentation ? { presentation: spec.presentation } : {}),
    risk: risk === 'destructive' || risk === 'always' || risk === 'budget' ? risk : 'unknown',
    options: spec.options.map((option) => options[option as keyof typeof options]),
    ...(state === 'pending' ? offeredPrefix(subject?.prefixGrant) : {}),
    // Show the complete decision subject, including the tool arguments and original summary.
    subjectText: JSON.stringify(spec.subject, null, 2),
    ...(expiresAt ? { expiresAt } : {}),
    ...(state === 'decided' && value.result?.reason === 'answered'
      ? {
          decision: {
            verdict: value.result.response.option,
            via: value.result.code === 'full-access' ? 'full-access' : 'human',
            ...(value.result.code ? { reason: value.result.code } : {}),
          },
        }
      : {}),
    ...(rewrite &&
    typeof rewrite === 'object' &&
    !Array.isArray(rewrite) &&
    typeof rewrite.summary === 'string' &&
    Array.isArray(rewrite.by)
      ? {
          rewrite: {
            summary: rewrite.summary,
            by: rewrite.by.filter((by): by is string => typeof by === 'string'),
          },
        }
      : {}),
  }
}

export function approvalExpiry(expiresAt: string | undefined, t: Translate, now = Date.now()): string {
  if (!expiresAt) return ''
  const remaining = Date.parse(expiresAt) - now
  if (!Number.isFinite(remaining)) return ''
  if (remaining <= 0) return t('app.approval.expired')
  const unit = remaining >= 3_600_000 ? 'hours' : 'minutes'
  const count = Math.ceil(remaining / (unit === 'hours' ? 3_600_000 : 60_000))
  return t(`app.approval.expires.${unit}${count === 1 ? 'One' : ''}`, { count })
}
