import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { AssistantMessage } from '@agnes/protocol'
import type { RegisteredTool } from '../../registry/tools.js'
import { type ContextHistory, freezeContextHistory } from '../../request/context-history.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import type { SessionImpl } from '../../step/session.js'
import {
  clarification,
  explicitReadOnly,
  externalWrite,
  instruction,
  literal,
  type Mandate,
  object,
} from './action-intent.js'
import { effectStatus, resolveReadSource, type Status } from './action-outcome.js'
import { callHeader, codeDelegate, disclosureIdentity, headerEvidence } from './request-offer.js'
import type { PlannedCall } from './tools.js'

export { observeActionResult } from './action-outcome.js'
export type ActionRequirement = {
  mandate: Mandate
  intentKey: string
  writerAvailable: boolean
  definition: string | undefined
  sourceDigest: string | null
  status: Status
  missing: string[]
  check(): void
}
const bindings = new WeakMap<ReadonlySet<string>, ActionRequirement>()
const prepared = new WeakMap<object, ActionRequirement>()
const publication = new WeakMap<object, () => void>()
export function publicationCheck(output: object) {
  return publication.get(output)
}

/** Replay only owner messages in this physical view. A new imperative starts a new delegation,
 * even if its arguments are byte-identical. A labeled clarification keeps the original event id. */
function deriveAction(
  s: SessionImpl,
  history: ContextHistory | undefined,
  triggerSeq: number,
  ownEffect?: string,
  requestTools?: readonly { name: string }[],
): ActionRequirement | undefined {
  if (!usesLayeredAssembly(s) || !history || !s.turn) return
  const trigger = history.rows.get(triggerSeq)
  if (!trigger || trigger.origin.incarnation !== history.incarnation)
    throw new CoreError('E_ENVELOPE', 'The active input has no verified owner in this view.')
  const resume =
    trigger.event.type === 'turn/start' &&
    trigger.event.origin === 'system' &&
    trigger.event.trust === 'trusted' &&
    object(trigger.event.data) &&
    trigger.event.data.trigger === 'approval-resume'
  const tools = [...s.turn.snapshot.byName.values()].filter(
    (t) => t.source.action || t.meta.outward || !t.meta.isReadOnly,
  )
  const offered = requestTools && new Set(requestTools.map((t) => t.name))
  const lastOffer = offered ? undefined : headerEvidence(history, s.turn.lastHeaderSeq ?? undefined)
  const available = (tool: RegisteredTool) =>
    offered
      ? offered.has(tool.name)
      : lastOffer?.some(
          (d) => d.decision === 'offered-definition' && d.reason === disclosureIdentity(tool, history),
        ) === true
  const writerAvailable = tools.some(available)
  const ownerInput =
    trigger.event.type === 'user/message' &&
    trigger.event.origin === 'principal' &&
    trigger.event.trust === 'trusted' &&
    trigger.event.actor.role === 'owner'
  const continuation = resume && object(trigger.event.data) ? trigger.event.data.continues : undefined
  const call =
    object(continuation) && typeof continuation.toolUseId === 'string'
      ? s.state.toolCalls.get(continuation.toolUseId)
      : undefined
  const evidence =
    call &&
    object(continuation) &&
    call.turn === continuation.turn &&
    call.step === continuation.step &&
    call.lane === s.lane &&
    trigger.event.sourceEventSeqs?.[0] === call.seq
      ? callHeader(history, history.rows.get(call.seq)?.event)
      : undefined
  const anchor = evidence?.find((d) => d.decision === 'action-owner')?.reason
  const rows = [...history.rows.values()]
    .filter((r) => r.origin.incarnation === history.incarnation)
    .map((r) => r.event)
  // A read-only code cell can park without an action-owner binding. Its approval
  // resumes only the attested parent call, under its original request and authority.
  if (
    resume &&
    !anchor &&
    call &&
    codeDelegate(s.turn.snapshot.byName.get(call.name)) &&
    evidence?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch) &&
    !rows.some(
      (row) =>
        row.seq > call.seq &&
        (row.type === 'user/message' ||
          (row.type === 'inbox' &&
            object(row.data) &&
            Array.isArray(row.data.items) &&
            row.data.items.length)),
    )
  )
    return
  const priorOwners = new Set(
    rows
      .filter((r) => r.type === 'request/header')
      .map((r) => headerEvidence(history, r.seq)?.find((d) => d.decision === 'action-owner')?.reason),
  )
  let mandate: Mandate | undefined
  for (const row of ownerInput || resume ? rows : []) {
    if (
      row.type !== 'user/message' ||
      row.origin !== 'principal' ||
      row.trust !== 'trusted' ||
      !object(row.data) ||
      row.data.kind === 'runtime_context'
    )
      continue
    if (!Array.isArray(row.data.content)) {
      mandate = tools.length ? { event: row, tool: undefined, needsOwner: true, fields: {} } : undefined
      continue
    }
    if (row.actor.role !== 'owner' || row.data.content.length !== 1) {
      const outward = row.data.content.some(
        (b) =>
          object(b) && b.type === 'text' && typeof b.text === 'string' && instruction(row, b.text, tools),
      )
      mandate =
        outward || tools.length ? { event: row, tool: undefined, needsOwner: true, fields: {} } : undefined
      continue
    }
    const block = row.data.content[0]
    if (!object(block) || block.type !== 'text' || typeof block.text !== 'string') {
      mandate = tools.length ? { event: row, tool: undefined, needsOwner: true, fields: {} } : undefined
      continue
    }
    if (resume && anchor && row.id !== anchor && !mandate) continue
    const readOnly = explicitReadOnly(block.text)
    const next = readOnly ? undefined : instruction(row, block.text, tools)
    if (next) {
      const role = next.tool?.source.action
      mandate = { ...next, originalTarget: role ? next.fields[role.target] : null }
    } else if (
      mandate &&
      row.actor.id === mandate.event.actor.id &&
      row.actor.org === mandate.event.actor.org &&
      clarification(mandate, block.text)
    ) {
      mandate.ownerUpdate = row.id
    } else if (readOnly && !resume) mandate = undefined
    else if (mandate) {
      mandate.conflict = true
      mandate.ownerUpdate = row.id
    } else if (
      (row.seq === triggerSeq && writerAvailable) ||
      priorOwners.has(row.id) ||
      externalWrite(block.text)
    )
      mandate = { event: row, tool: undefined, fields: {} }
  }
  if (resume && (!anchor || mandate?.event.id !== anchor))
    mandate = { event: trigger.event, tool: undefined, conflict: true, fields: {} }
  if (!resume && !ownerInput)
    mandate = { event: trigger.event, tool: undefined, needsOwner: true, fields: {} }
  if (!mandate) return
  if (mandate.tool) {
    const current = disclosureIdentity(mandate.tool, history)
    for (const row of rows) {
      if (row.seq <= mandate.event.seq || row.type !== 'request/header') continue
      const prior = headerEvidence(history, row.seq)
      if (
        prior?.some((d) => d.decision === 'action-owner' && d.reason === mandate!.event.id) &&
        !prior.some((d) => d.decision === 'action-definition' && d.reason === current)
      )
        mandate.conflict = true
    }
  }
  resolveReadSource(s, rows, mandate)
  const { tool, fields } = mandate
  const roles = tool?.source.action
  const missing: string[] = roles
    ? []
    : [mandate.needsOwner ? 'explicit owner authorization' : 'action and destination']
  if (tool && roles) {
    for (const k of tool.parameters.required ?? []) {
      if (Object.hasOwn(fields, k) || missing.includes(k)) continue
      const prop = tool.parameters.properties[k]
      if (!(mandate.readResource && k === roles.body) && prop && Object.hasOwn(prop, 'default'))
        fields[k] = prop.default
      else missing.push(k)
    }
  }
  if (roles) {
    for (const k of [roles.target, roles.body]) {
      if (
        !(mandate.readResource && k === roles.body) &&
        !Object.hasOwn(fields, k) &&
        Object.hasOwn(tool!.parameters.properties[k], 'default')
      )
        fields[k] = tool!.parameters.properties[k].default
      if (!literal(fields[k]) && !missing.includes(k)) missing.push(k)
    }
  }
  const pending = (s.latest('inbox') as { items?: { actor?: { role?: string } }[] } | undefined)?.items
  if (pending?.some((item) => item.actor?.role === 'owner')) mandate.conflict = true
  if (mandate.conflict) missing.push('a new explicit delegation for the changed fields')
  const body = roles && fields[roles.body]
  const sourceDigest = literal(body) ? sha256Hex(body) : null
  const intentKey = sha256Hex(
    canonicalJson([
      history.incarnation,
      history.lane,
      mandate.event.id,
      tool?.name,
      mandate.originalTarget ?? null,
    ]),
  )
  const readName = mandate.readResource && roles?.readSource?.tool
  const readFingerprint = readName && s.turn.snapshot.byName.get(readName)?.definitionFingerprint
  const definition = disclosureIdentity(tool, history)
  const inputStamp = s.admittedInputStamp
  const inboxChangedDuringFreeze = (s.state.registers.inbox.get(s.lane)?.seq ?? 0) > history.cut
  const check = () => {
    history.check()
    if (tool && definition !== disclosureIdentity(s.currentTools().resolve(tool.name), history))
      throw new CoreError('E_ENVELOPE', 'The authorized action definition changed.')
    if (readName && s.currentTools().resolve(readName)?.definitionFingerprint !== readFingerprint)
      throw new CoreError('E_ENVELOPE', 'The authorized read source changed.')
    if (inboxChangedDuringFreeze || s.admittedInputStamp !== inputStamp)
      throw new Error('Action input changed before verification.')
  }
  return {
    mandate,
    writerAvailable: tool ? available(tool) : writerAvailable,
    definition,
    intentKey,
    sourceDigest,
    missing,
    status: effectStatus(rows, mandate, sourceDigest, ownEffect),
    check,
  }
}

export async function currentAction(s: SessionImpl, history?: ContextHistory) {
  if (!usesLayeredAssembly(s)) return
  const op = s.op()
  if (!op) return
  if (!s.turn) await s.rehydrateTurn(op)
  return deriveAction(s, history ?? (await freezeContextHistory(s)), op.meta.triggerSeq)
}

/** Freeze the author-facing assistant commit before projecting its safe content. */
export async function assistantPublication(s: SessionImpl, message: Omit<AssistantMessage, 'requestSeq'>) {
  if (!usesLayeredAssembly(s)) return { content: message.content, check: () => {} }
  const stamp = s.admittedInputStamp
  const history = await freezeContextHistory(s)
  const action = await currentAction(s, history)
  return {
    content: action
      ? message.stopReason === 'tool_use'
        ? []
        : [{ type: 'text' as const, text: actionAnswer(action) }]
      : message.content,
    check() {
      history?.check()
      action?.check()
      if (s.admittedInputStamp !== stamp)
        throw new CoreError('E_ENVELOPE', 'Assistant publication input changed.')
    },
  }
}

export function preparedAction(output: object) {
  return prepared.get(output)
}

export function prepareAction(
  s: SessionImpl,
  history: ContextHistory | undefined,
  output: { request: { tools: readonly { name: string }[] } },
  triggerSeq: number,
) {
  if (history && usesLayeredAssembly(s)) {
    const stamp = s.admittedInputStamp
    publication.set(output, () => {
      history.check()
      if (stamp !== s.admittedInputStamp)
        throw new CoreError('E_ENVELOPE', 'Input changed before publication.')
    })
  }
  const req = deriveAction(s, history, triggerSeq, undefined, output.request.tools)
  if (req) {
    prepared.set(output, req)
    if (req.mandate.tool) watchClaims(s, req.mandate.tool.name)
  }
}

function bindingDigest(req: ActionRequirement) {
  return sha256Hex(
    canonicalJson([
      req.intentKey,
      req.sourceDigest,
      req.definition ?? null,
      req.mandate.ownerUpdate ?? req.mandate.event.id,
      req.mandate.conflict ?? false,
      req.mandate.fields,
    ]),
  )
}

export function actionBinding(output: object) {
  const req = prepared.get(output)
  return req
    ? {
        binding: bindingDigest(req),
        owner: req.mandate.event.id,
        definition: req.definition,
        intentKey: req.intentKey,
        sourceDigest: req.sourceDigest,
        status: req.status,
      }
    : undefined
}

// Keep the latest claim for each guarded tool through its settlement. The log notifies
// under its writer drain and drops this observer on close. Reopen reconstructs older claims from rows.
const observedClaims = new WeakMap<object, Map<string, { seq: number; effectId: string } | null>>()
function watchClaims(s: SessionImpl, name: string) {
  const log = s.d.log
  let claims = observedClaims.get(log)
  if (!claims) {
    const watched = new Map<string, { seq: number; effectId: string } | null>()
    log.observeCommitted(['effect/intent'], (rows) => {
      for (const row of rows) {
        const d = row.data as { kind: string; effectId: string; tool?: { name: string } }
        const key = canonicalJson([row.lane, d.tool?.name])
        if (d.kind === 'tool' && row.origin === 'system' && row.trust === 'trusted' && watched.has(key))
          watched.set(key, { seq: row.seq, effectId: d.effectId })
      }
    })
    claims = watched
    observedClaims.set(log, claims)
  }
  const key = canonicalJson([s.lane, name])
  if (!claims.has(key)) claims.set(key, null)
  return () => claims.get(key)
}

/** Recover the claim from the committed primary header and the model call that followed it.
 * Ignore only the current authenticated effect during recovery. Approval cannot replace this proof. */
export function actionDispatchGuard(
  s: SessionImpl,
  history: ContextHistory | undefined,
  call: PlannedCall,
  tool: RegisteredTool,
  ownEffect?: string,
) {
  if (
    !usesLayeredAssembly(s) ||
    (!tool.source.action && !tool.meta.outward && call.resolvedPolicy.isReadOnly)
  )
    return
  const op = s.op()
  const req = history && op ? deriveAction(s, history, op.meta.triggerSeq, ownEffect) : undefined
  if (
    codeDelegate(tool) &&
    !s.preset.codeRuntime?.rawIo &&
    call.resolvedPolicy.requiresApproval === 'always' &&
    !req?.mandate.needsOwner &&
    !req?.mandate.conflict
  )
    return
  const origin = history?.rows.get(call.argsSeq)
  const data = origin?.event.data
  const latestClaim = watchClaims(s, tool.name)
  let binding: string | undefined
  let changedInput = false
  let originalInbox = new Set<string>()
  for (const { event, origin } of history?.rows.values() ?? []) {
    if (origin.incarnation !== history?.incarnation || event.origin !== 'system' || event.trust !== 'trusted')
      continue
    if (event.type === 'inbox') {
      const items = (event.data as { items?: { itemId: string }[] } | null)?.items ?? []
      if (event.seq < call.argsSeq) originalInbox = new Set(items.map((i) => i.itemId))
      else if (items.some((i) => !originalInbox.has(i.itemId))) changedInput = true
    }
  }
  const original = history && callHeader(history, origin?.event)
  binding = original?.some((d) => d.decision === 'auth-epoch' && d.reason === history?.authEpoch)
    ? original.find((d) => d.decision === 'action-binding')?.reason
    : undefined
  const authorized =
    req &&
    binding === bindingDigest(req) &&
    !changedInput &&
    !req.mandate.conflict &&
    !req.missing.length &&
    req.status === 'ready' &&
    req.mandate.tool?.definitionFingerprint === tool.definitionFingerprint &&
    origin?.origin.incarnation === history?.incarnation &&
    origin?.event.origin === 'model' &&
    origin.event.trust === 'trusted' &&
    origin.event.type === 'tool/call' &&
    object(data) &&
    data.name === call.name &&
    data.toolUseId === call.toolUseId &&
    data.definitionFingerprint === tool.definitionFingerprint &&
    canonicalJson(data.args) === canonicalJson(call.args) &&
    canonicalJson(call.args) === canonicalJson(req.mandate.fields)
  return (self?: string) => {
    const recent = latestClaim()
    if (
      (recent && recent.seq > (history?.cut ?? 0) && recent.effectId !== self) ||
      !authorized ||
      !req ||
      s.currentTools().resolve(call.name)?.definitionFingerprint !== tool.definitionFingerprint ||
      [...s.state.pendingEffects.values()].some(
        (e) =>
          e.lane === s.lane &&
          e.kind === 'tool' &&
          e.tool?.name === call.name &&
          e.effectId !== self &&
          e.intentSeq > req.mandate.event.seq,
      )
    )
      throw new CoreError('E_ENVELOPE', 'The owner delegation is stale, claimed, or unverified.')
    req.check()
  }
}

export function actionSendAuthorization(
  history: ContextHistory,
  guard: ReturnType<typeof actionDispatchGuard>,
  self: string,
) {
  if (!guard) return history.recheck
  return async () => {
    const check = await history.recheck()
    return () => {
      check()
      guard(self)
    }
  }
}

export function bindAction(output: object, offered: ReadonlySet<string>) {
  const requirement = prepared.get(output)
  if (requirement) bindings.set(offered, requirement)
  return requirement
}

export function checkAction(
  s: SessionImpl,
  tool: RegisteredTool,
  args: unknown,
  offered: ReadonlySet<string>,
  readOnly: boolean,
) {
  if (!usesLayeredAssembly(s)) return
  const req = bindings.get(offered)
  if (
    codeDelegate(tool) &&
    !s.preset.codeRuntime?.rawIo &&
    !req?.mandate.needsOwner &&
    !req?.mandate.conflict
  )
    return
  if (!tool.source.action && !tool.meta.outward && readOnly) return
  if (!req || req.mandate.tool?.definitionFingerprint !== tool.definitionFingerprint || !tool.source.action)
    return 'Ask the owner to specify the action and destination. No matching delegation is bound.'
  req.check()
  if (req.status !== 'ready')
    return 'This action already has a claim. Check its receipt before another submission.'
  if (req.missing.length) return 'Ask the owner for ' + req.missing.join(', ') + ' before submitting.'
  if (canonicalJson(args) !== canonicalJson(req.mandate.fields))
    return 'The arguments differ from the exact owner-authorized fields. Ask for clarification.'
  req.status = 'unknown' // reserve this candidate within the batch; recovery reads the durable effect.
}

export function actionAnswer(req: ActionRequirement) {
  req.check()
  if (req.status === 'refused') return 'Approval was refused or expired. A new delegation is required.'
  if (req.mandate.conflict && req.status !== 'unknown')
    return 'Please confirm a new delegation for the changed fields before any further submission.'
  if (req.status === 'verified' && !req.missing.length)
    return 'Completed. The receipt confirms the destination and exact content.'
  if (req.status === 'unattested')
    return 'The receiver did not confirm this submission. Reconcile the action before retrying.'
  if (req.status === 'unverified')
    return 'Submitted. The final destination and content have not been verified.'
  if (req.status === 'unknown')
    return 'The outcome is unknown. Reconcile the existing action before sending it again.'
  if (!req.writerAvailable && !req.mandate.needsOwner)
    return 'The action has not been submitted. No matching write tool was available in this request.'
  if (req.missing.length)
    return 'The action has not been submitted. Please specify ' + req.missing.join(', ') + ' for this action.'
  return 'The action has not been submitted.'
}
