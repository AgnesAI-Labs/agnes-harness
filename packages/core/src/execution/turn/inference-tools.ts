import type { ToolCallState } from '@agnes/core-common/step/op-state'
import type { EventInput } from '@agnes/core-common/types'
import { normalizeEvalArgAliases } from '../../step/eval-arg-aliases.js'
import type { SessionImpl, TurnMemory } from '../../step/session.js'
import { toolArgumentFeedback } from '../../step/tool-args.js'
import { toolCallPayload } from '../../step/tool-call.js'
import { checkModelToolCall } from './tool-call-check.js'
import {
  admitToolFrames,
  boundedDiagnostic,
  type ReceiptWindow,
  resultBudgetEvent,
} from './tool-result-records.js'

/** Fold completed model tool calls into their audit and admitted batch, preserving call order. */
export async function planModelToolCalls(
  s: SessionImpl,
  t: TurnMemory,
  calls: Array<{ name: string; args: unknown }>,
  offered: ReadonlySet<string>,
  truncated: boolean,
  events: EventInput[],
  measured?: ReceiptWindow,
) {
  const aliases = s.preset.tools.evalTweaks.includes('arg-aliases')
  const batch = (truncated ? [] : calls).map((c) => {
    const ordinal = t.ordinal++
    const args = aliases ? normalizeEvalArgAliases(c.name, c.args) : c.args
    return { ...c, args, ordinal, toolUseId: s.d.ids.toolUseId(ordinal) }
  })
  if (!(await admitToolFrames(s, batch, measured))) {
    events.push(resultBudgetEvent(s, batch))
    return undefined
  }
  const planned: ToolCallState[] = []
  const refusedCalls: EventInput[] = []
  // A truncated answer's tool calls are dropped rather than run: the arguments were cut off
  // mid-serialisation, so what survives is a call the model did not finish asking for.
  for (const c of batch) {
    const { ordinal, toolUseId } = c
    const { refusal, policy, events: validationEvents } = checkModelToolCall(s, c, offered, toolUseId)
    refusedCalls.push(...validationEvents)
    events.push(
      s.ev(
        'tool/call',
        toolCallPayload(
          { toolUseId, name: c.name, args: c.args, ordinal },
          t.snapshot.byName.get(c.name)?.meta.presentation,
          policy,
          s.d.log.contextIdentity?.metadata.contextPipeline.results === 'typed'
            ? t.snapshot.byName.get(c.name)?.meta.resultPolicy
            : undefined,
        ),
        { origin: 'model' },
      ),
    )
    const feedback = refusal?.code === 'TOOL_ARGS_INVALID' ? toolArgumentFeedback(refusal.text) : undefined
    if (refusal) {
      const result: import('@agnes/extension-api').ToolResult = {
        content: [
          { type: 'text', text: refusal.text },
          ...(feedback ? [{ type: 'text' as const, text: JSON.stringify(feedback) }] : []),
        ],
        ...(feedback ? { structured: feedback } : {}),
      }
      const cost = boundedDiagnostic(s, toolUseId, result)
      refusedCalls.push(
        s.ev('tool/result', {
          toolUseId,
          isError: true,
          code: refusal.code,
          ...result,
          ...cost,
          enforcement: s.d.runtime.enforcement(),
          authz: { decisionId: 'n/a' },
        }),
      )
    }
    const baseCall = {
      ordinal,
      toolUseId,
      name: c.name,
      argsSeq: 1,
      replay: policy?.resolvedPolicy.replay ?? 'never',
    }
    if (refusal) {
      planned.push(
        policy ? { ...baseCall, status: 'completed', ...policy } : { ...baseCall, status: 'completed' },
      )
    } else {
      if (!policy) throw new Error('validated tool call lacks resolved policy')
      planned.push({ ...baseCall, status: 'planned', ...policy })
    }
  }
  events.push(...refusedCalls)
  return planned
}
