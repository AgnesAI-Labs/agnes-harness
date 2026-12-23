import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { OpContext } from '../../step/session.js'
import { turnMaxSteps } from '../../step/step-cap.js'
import { turnTimeLimit } from '../../step/time-limit.js'
import { isUnattended } from '../../step/turn-restore.js'
import { closingRequest } from './wrap-up.js'

// This prefix is also the durable once-per-turn marker, including on resume.
const reviewPrefix = 'Before finalizing, the execution record may lack a passing check'

function reviewNote(disk: boolean) {
  if (disk)
    return `${reviewPrefix} or still show a failure. Check only unchecked gaps within scope, permissions, and time; do not re-run expensive training, full builds, or broad sweeps if passing evidence from the current deliverable already exists.
1. Reread the request. Verify the actual deliverable on disk and run the requested entry point end-to-end. Match every explicit filename, path, flag/option value, field name, command prefix, exit statement, punctuation, and format literally—even where an equivalent spelling behaves the same. For model/pipeline inputs, use only the plain default format/loader conversion and remove any unstated normalization, centering, or remembered dataset constants (never keep them for higher sample confidence or margins).
2. For algorithms, transformations, or thresholds not yet tested beyond one example, run one small fast synthetic boundary or shifted check in a single step to verify proportional behavior without hardcoded ranges or silent fallback.
3. Confirm no unrequested specialized external solver or game engine was probed, installed, or invoked (even for verification) and no web/code search or benchmark lookup was used. Confirm deliverables are real (never placeholder binaries/logs) and leave no unintended changes.
Batch needed checks into one step. Fix mismatches and finish immediately once requirements pass.`
  return `${reviewPrefix} after the last edit or contain an unresolved failure. Inspect the actual deliverable and prior evidence. If needed and permitted, run one small non-destructive check where competing interpretations give different results. Predict the result independently from the user's requirements, compare it to the observed result and preserve the failing exit status. Compare the delivered paths, entry point, command format and constraints literally against each explicit requirement. Fix any mismatch now and recheck the affected behavior. If evidence already suffices, finish now. Respect the original scope, budget and reply format.`
}

function terminalReply(text: string) {
  if (!/[\p{L}\p{N}]/u.test(text)) return true
  if (
    /^(?:i give up|i cannot (?:complete|solve) (?:this|the) task|no solution(?: exists)?|我放弃(?:了)?|这道题无解|无法完成(?:该|此)任务)[.!。！\s]*$/iu.test(
      text,
    )
  )
    return true
  // A clear final status plus exhausted budget. Mere mentions of failure are not enough.
  const opening = text.slice(0, 256).replace(/^\*{1,2}/, '')
  return (
    /^(?:not completed\b|i ran out of (?:the turn's )?time\b|i (?:could not|was unable to) complete (?:this|the) task\b|任务未完成)/i.test(
      opening,
    ) &&
    (/(?:ran out of (?:the turn's )?time|(?:time|budget|deadline) (?:is )?(?:expired|exhausted)|时间已耗尽)/i.test(
      text,
    ) ||
      /\b(?:did not|could not|couldn't|failed to) (?:finish|complete) (?:within|inside|before) [^.!?\n]{0,48}\b(?:budget|deadline|time limit)\b/i.test(
        text,
      )) &&
    !/(?:\bbut\b|\bnow (?:passes|works|complete)|\b(?:subsequently|later (?:completed|fixed|succeeded)|now verified|eventually (?:finished|succeeded))\b|但已|已完成)/i.test(
      text,
    )
  )
}

const TRIVIAL_SHELL_HEAD =
  /^(?:ls|ll|pwd|cat|head|tail|wc|stat|file|find|grep|rg|ag|sed|tee|ln|readlink|realpath|dirname|basename|chmod|chown|rm|mv|cp|mkdir|rmdir|touch|cd|echo|printf|ps|df|du|free|nproc|uname|which|whereis|type|env|export|true|sleep|date|id|whoami|git\s+(?:status|diff|log|branch|rev-parse|add|commit|checkout|reset)|command\s+-[vV])\b/

// A hint for skipping an optional reminder. Never used to approve or execute a command.
function testHint(data: Record<string, unknown>, dv: boolean): boolean {
  const args = data.args as { command?: unknown; cmd?: unknown } | null
  const command = args?.command ?? args?.cmd
  if (typeof command !== 'string') return false
  if (/(?:^|[\s;&|])(?:pytest\b|unittest\b|ctest\b|(?:go|cargo|npm|pnpm|bun|make)\s+test\b)/m.test(command))
    return true
  if (!dv) return /(?:^|[\s;&|])assert\b/m.test(command)
  // In minimal-code-dv, any non-trivial post-edit shell execution that exits 0 counts as a check,
  // avoiding an expensive extra review turn when the model already ran and verified its deliverable.
  const segments = command
    .split(/(?:&&|\|\||;|\n)/)
    .map((s) => s.trim().replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+|sudo)\s+)+/, ''))
    .filter(Boolean)
  return segments.some((seg) => !TRIVIAL_SHELL_HEAD.test(seg))
}

// Read the turn ledger rather than the projected context, so a resumed or compacted
// turn sees the same reminder. Do not copy tool text into the follow-up message.
export async function deliveryReview(ctx: OpContext): Promise<string | undefined> {
  const { session: s, state: op, signal } = ctx
  const turn = s.turn
  if (!op || signal.aborted || !turn || !isUnattended(turn)) return
  const limit = turnTimeLimit(turn)
  const max = turnMaxSteps(s)
  if (!limit || (max !== null && max - op.step < 4)) return
  const last = s.lastSeq
  const current = () =>
    !signal.aborted &&
    s.turn === turn &&
    s.lastSeq === last &&
    limit.deadlineAt - s.d.clock() >= 60_000 &&
    !closingRequest(s)
  if (!current()) return

  const dv = ctx.preset.name === 'minimal-code-dv'
  const pending = new Map<string, { name: unknown; hint: boolean }>()
  let edited = false
  let after = false
  let uncertain = false
  let answer: string | undefined
  const pages = scanPages((q) => s.d.log.scan(q), {
    lane: s.lane,
    fromSeq: op.meta.triggerSeq,
    toSeq: last,
    type: ['assistant/message', 'user/message', 'repair/decision', 'tool/call', 'tool/result'],
  })
  for await (const page of pages) {
    if (!current()) return
    for (const row of page) {
      const d = (row.data ?? {}) as Record<string, unknown>
      if (row.type === 'repair/decision') return
      if (
        row.type === 'user/message' &&
        d.kind === 'runtime_context' &&
        Array.isArray(d.content) &&
        d.content.some(
          (p) => p?.type === 'text' && typeof p.text === 'string' && p.text.startsWith(reviewPrefix),
        )
      )
        return
      if (row.type === 'assistant/message' && Array.isArray(d.content)) {
        answer = d.content
          .filter((p) => p?.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text)
          .join('')
          .trim()
        continue
      }
      const id = d.toolUseId
      if (typeof id !== 'string') continue
      if (row.type === 'tool/call') {
        pending.set(id, { name: d.name, hint: d.name === 'shell' && testHint(d, dv) })
        continue
      }
      if (row.type !== 'tool/result') continue
      const call = pending.get(id)
      if (!call) continue
      pending.delete(id)
      const ok = d.isError === false
      if (call.name === 'write' || call.name === 'edit') {
        if (ok) {
          edited = true
          after = false
        }
        uncertain = !ok
      } else if (call.name === 'shell') {
        // A non-error exit 1 is a neutral query result, never a passing test.
        if (ok && d.exitCode === 1 && d.signal == null && d.timedOut === false && d.providerExecuted === true)
          continue
        if (!ok || d.exitCode !== 0 || d.timedOut !== false || d.signal != null) {
          uncertain = true
          after = false
        } else if (call.hint) {
          after = true
          uncertain = false
        }
      }
    }
  }
  // Only skip unambiguous terminal replies. Quoted phrases or partial failures still get reviewed.
  if (answer !== undefined && terminalReply(answer)) return
  if (!(uncertain || (edited && !after)) || !current()) return
  return reviewNote(dv)
}
