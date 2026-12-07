import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import { canonicalJson, sha256Hex, utf8 } from '@agnes/core-common/request/hash'
import { CoreError, type Event } from '@agnes/core-common/types'
import type { HostDispatchObservation } from '@agnes/core-effects/effects/tool-dispatch'
import type { RegisteredTool } from '../../registry/tools.js'
import type { ContextHistory } from '../../request/context-history.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import type { SessionImpl } from '../../step/session.js'
import type { PlannedCall } from './tools.js'

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const literal = (s: unknown): s is string =>
  typeof s === 'string' && !!s.trim() && new TextDecoder('utf-8', { ignoreBOM: true }).decode(utf8(s)) === s

type Mandate = {
  event: Event
  tool: RegisteredTool | undefined
  conflict?: boolean
  needsOwner?: boolean
  originalTarget?: unknown
  readResource?: string
  fields: Record<string, unknown>
}
type Status = 'ready' | 'unverified' | 'unknown' | 'verified'
export type ActionRequirement = {
  mandate: Mandate
  intentKey: string
  sourceDigest: string | null
  status: Status
  missing: string[]
  check(): void
}
const bindings = new WeakMap<ReadonlySet<string>, ActionRequirement>()
const prepared = new WeakMap<object, ActionRequirement>()

function readObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return object(value) ? value : undefined
  } catch {
    return undefined
  }
}

// A verb only identifies a candidate capability. Bind values from the owner's explicit
// arguments, or the delimited literal following an unambiguous destination.
function instruction(row: Event, text: string, tools: readonly RegisteredTool[]): Mandate | undefined {
  const command = text.trimStart().replace(/^(?:(?:can|could|would) you (?:please )?|please\s+|请\s*)/iu, '')
  const matches = tools.filter((t) =>
    [t.name, t.source.action?.verb].some(
      (verb) =>
        verb &&
        command.toLowerCase().startsWith(verb.toLowerCase()) &&
        /^(?:\s|到|至|$)/u.test(command.slice(verb.length)),
    ),
  )
  const candidate = matches.length === 1 ? matches[0] : undefined
  if (
    !matches.length &&
    !/^(?:post|publish|send|email|upload|comment|copy|submit|forward)\b|^write\s+(?:to|into|the file|a file)\b|^(?:发布|转发|发送|逐字复制|发表评论)/iu.test(
      command,
    )
  )
    return
  const fields: Record<string, unknown> = Object.create(null)
  const mandate: Mandate = { event: row, tool: candidate, fields }
  const roles = candidate?.source.action
  if (!roles || !candidate) return mandate
  const verb = [candidate.name, roles.verb].find(
    (v) =>
      command.toLowerCase().startsWith(v.toLowerCase()) && /^(?:\s|到|至|$)/u.test(command.slice(v.length)),
  )!
  const tail = command.slice(verb.length).trimStart()
  const args = readObject(tail)
  if (args) return { ...mandate, fields: args }
  const destination = /^(?:to\s+|[到至]\s*)([^\s:：]+)(?:[:：] ?([\s\S]+))?$/iu.exec(tail)
  if (destination) {
    fields[roles.target] = destination[1]
    if (destination[2] !== undefined) fields[roles.body] = destination[2]
  }
  const from = /^from\s+([^\s]+)\s+to\s+([^\s]+)$/iu.exec(tail)
  if (from && roles.readSource) {
    mandate.readResource = from[1]!
    fields[roles.target] = from[2]
  }
  const quoted = /^"([^"]*)"\s+to\s+([^\s]+)$/iu.exec(tail)
  if (quoted) {
    fields[roles.body] = quoted[1]
    fields[roles.target] = quoted[2]
  }
  return mandate
}

function clarification(mandate: Mandate, text: string) {
  const roles = mandate.tool?.source.action
  if (!roles) return false
  const args = readObject(text)
  const field = /^(?:the )?([A-Za-z_][A-Za-z0-9_]*)(?:: ?| is )([\s\S]+)$/iu.exec(text)
  let update = args ?? (field ? { [field[1]!]: field[2] } : undefined)
  if (!update && text.trimStart().startsWith('"')) {
    // A JSON string reply to the single missing literal slot has exact, recoverable bytes.
    const missing = [roles.target, roles.body].filter((k) => !Object.hasOwn(mandate.fields, k))
    try {
      const value: unknown = JSON.parse(text)
      if (missing.length === 1 && literal(value)) update = { [missing[0]!]: value }
    } catch {
      /* An incomplete literal grants no new field. */
    }
  }
  if (!update) {
    // A confirmation or a reference to the previous action is not a new delegation.
    // Preserve its claim and missing fields through the next guarded response.
    return /^(?:yes|okay|ok|same|the same|use (?:it|that|the same)|as (?:above|before)|that's (?:right|it)|是的|同上|还是那个)(?:\b|[\s.,!。！]|$)/iu.test(
      text.trim(),
    )
  }
  if (!Object.keys(update).length || (mandate.readResource && Object.hasOwn(update, roles.body))) return false
  // A clarification fills a gap. It never retargets an already bound write.
  for (const [k, v] of Object.entries(update)) {
    if (!Object.hasOwn(mandate.tool!.parameters.properties ?? {}, k)) return false
    if (Object.hasOwn(mandate.fields, k) && canonicalJson(mandate.fields[k]) !== canonicalJson(v))
      mandate.conflict = true
  }
  if (mandate.conflict) return true
  mandate.fields = { ...mandate.fields, ...update }
  return true
}

/** Capture the receiver's structured result before any result presentation hook can replace it.
 * A crash between this observation and settlement still leaves the action unverified. */
export function observeActionResult(
  s: SessionImpl,
  history: ContextHistory | undefined,
  call: PlannedCall,
  effectId: string,
  execution: Promise<HostDispatchObservation>,
) {
  const snapshot = s.turn?.snapshot
  const observe =
    usesLayeredAssembly(s) &&
    history &&
    (snapshot?.byName.get(call.name)?.source.action ||
      call.name === 'tool_describe' ||
      snapshot?.defs.some(
        (def) => snapshot.byName.get(def.name)?.source.action?.readSource?.tool === call.name,
      ))
  if (!observe || !history) return execution
  return execution.then(async (result) => {
    if (result.phase === 'responded') {
      const raw = result.result
      const data = {
        effectId,
        toolUseId: call.toolUseId,
        definitionFingerprint: call.definitionFingerprint,
        ok: raw.isError !== true,
        structuredDigest: raw.structured === undefined ? null : sha256Hex(canonicalJson(raw.structured)),
      }
      await s.d.log.append(
        [s.ev('x/core/action-receipt', data, { ignorable: true, sourceEventSeqs: [call.argsSeq] })],
        { commitCheck: history.check },
      )
    }
    return result
  })
}

function originalReceipt(
  row: Event,
  effectId: string,
  toolUseId: string,
  argsSeq: number,
  fingerprint: string,
  structured: unknown,
) {
  const d = row.data
  return (
    row.type === 'x/core/action-receipt' &&
    row.origin === 'system' &&
    row.trust === 'trusted' &&
    row.sourceEventSeqs?.length === 1 &&
    row.sourceEventSeqs[0] === argsSeq &&
    object(d) &&
    d.ok === true &&
    d.effectId === effectId &&
    d.toolUseId === toolUseId &&
    d.definitionFingerprint === fingerprint &&
    d.structuredDigest === sha256Hex(canonicalJson(structured))
  )
}

/** A selected read is evidence only after the registered read-only tool returned the
 * complete named resource and its physical effect settled successfully in this view. */
function resolveReadSource(s: SessionImpl, rows: readonly Event[], mandate: Mandate) {
  const roles = mandate.tool?.source.action
  const source = roles?.readSource
  if (!roles || !source || !mandate.readResource) return
  const read = s.turn?.snapshot.byName.get(source.tool)
  if (!read?.meta.isReadOnly) return
  let selectedUse: string | undefined
  const calls = new Map<string, number>()
  const effects = new Map<string, string>()
  const results = new Map<string, string>()
  const originals = new Map<string, Event>()
  for (const row of rows) {
    const d = row.data
    if (row.seq <= mandate.event.seq || !object(d)) continue
    if (
      row.type === 'tool/call' &&
      row.origin === 'model' &&
      row.trust === 'trusted' &&
      d.name === read.name &&
      d.definitionFingerprint === read.definitionFingerprint &&
      object(d.resolvedPolicy) &&
      d.resolvedPolicy.isReadOnly === true &&
      object(d.args) &&
      d.args[source.argument] === mandate.readResource &&
      typeof d.toolUseId === 'string'
    ) {
      selectedUse = d.toolUseId
      calls.set(d.toolUseId, row.seq)
      delete mandate.fields[roles.body]
    }
    if (
      row.type === 'effect/intent' &&
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      d.kind === 'tool' &&
      object(d.tool) &&
      d.tool.name === read.name &&
      typeof d.tool.toolUseId === 'string' &&
      typeof d.argsSeq === 'number' &&
      calls.get(d.tool.toolUseId) === d.argsSeq &&
      typeof d.effectId === 'string'
    )
      effects.set(d.effectId, d.tool.toolUseId)
    if (row.type === 'x/core/action-receipt' && typeof d.toolUseId === 'string')
      originals.set(d.toolUseId, row)
    if (
      row.type === 'tool/result' &&
      row.origin === 'tool:' + read.name &&
      typeof d.toolUseId === 'string' &&
      d.isError === false &&
      calls.has(d.toolUseId) &&
      row.sourceEventSeqs?.includes(calls.get(d.toolUseId)!) &&
      object(d.structured) &&
      d.structured[source.resource] === mandate.readResource &&
      d.structured[source.complete] === true &&
      literal(d.structured[source.body])
    ) {
      const original = originals.get(d.toolUseId)
      const id = original && (original.data as { effectId: string }).effectId
      if (
        original &&
        id &&
        effects.get(id) === d.toolUseId &&
        originalReceipt(
          original,
          id,
          d.toolUseId,
          calls.get(d.toolUseId)!,
          read.definitionFingerprint,
          d.structured,
        )
      )
        results.set(d.toolUseId, d.structured[source.body] as string)
    }
    if (
      row.type === 'effect/settled' &&
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      d.outcome === 'ok' &&
      typeof d.effectId === 'string' &&
      effects.has(d.effectId)
    ) {
      const value = results.get(effects.get(d.effectId)!)
      if (value !== undefined && selectedUse === effects.get(d.effectId)) mandate.fields[roles.body] = value
    }
  }
}

function effectStatus(
  rows: readonly Event[],
  mandate: Mandate,
  sourceDigest: string | null,
  ownEffect?: string,
): Status {
  const tool = mandate.tool
  const roles = tool?.source.action
  if (!tool || !roles) return 'ready'
  const calls = new Map<number, Event>()
  const intents = new Map<string, Event>()
  const receipts = new Map<string, Event>()
  const responded = new Map<string, number>()
  const settled = new Map<string, string>()
  for (const row of rows) {
    if (row.seq <= mandate.event.seq || !object(row.data)) continue
    const d = row.data
    if (row.type === 'tool/call' && row.trust === 'trusted' && row.origin === 'model' && d.name === tool.name)
      calls.set(row.seq, row)
    if (
      row.type === 'effect/intent' &&
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      d.kind === 'tool' &&
      object(d.tool) &&
      d.tool.name === tool.name &&
      typeof d.effectId === 'string' &&
      typeof d.argsSeq === 'number' &&
      calls.has(d.argsSeq)
    )
      if (d.effectId !== ownEffect) intents.set(d.effectId, row)
    if (row.type === 'tool/result' && row.origin === 'tool:' + tool.name && typeof d.toolUseId === 'string')
      receipts.set(d.toolUseId, row)
    if (
      row.type === 'x/core/tool-dispatch' &&
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      d.phase === 'responded' &&
      typeof d.toolUseId === 'string' &&
      row.sourceEventSeqs?.length === 1
    )
      responded.set(d.toolUseId, row.sourceEventSeqs[0]!)
    if (
      row.type === 'effect/settled' &&
      row.trust === 'trusted' &&
      row.origin === 'system' &&
      typeof d.effectId === 'string' &&
      typeof d.outcome === 'string'
    )
      settled.set(d.effectId, d.outcome)
  }
  if (!intents.size) return 'ready'
  if (intents.size !== 1) return 'unknown'
  const [effectId, intent] = [...intents][0]!
  const d = intent.data as { argsSeq: number; tool: { toolUseId: string } }
  const call = calls.get(d.argsSeq)!.data as {
    args: Record<string, unknown>
    toolUseId: string
    definitionFingerprint?: string
  }
  const result = receipts.get(d.tool.toolUseId)
  const receipt = result?.data as
    | { isError?: boolean; dispatchPhase?: string; structured?: unknown }
    | undefined
  if (
    settled.get(effectId) !== 'ok' ||
    !result?.sourceEventSeqs?.includes(d.argsSeq) ||
    receipt?.isError ||
    responded.get(call.toolUseId) !== d.argsSeq ||
    call.toolUseId !== d.tool.toolUseId
  )
    return 'unknown'
  if (
    call.definitionFingerprint !== tool.definitionFingerprint ||
    !sourceDigest ||
    !literal(call.args?.[roles.body]) ||
    sha256Hex(call.args[roles.body] as string) !== sourceDigest ||
    call.args[roles.target] !== mandate.fields[roles.target]
  )
    return 'unverified'
  const proof = receipt?.structured
  if (
    !roles.receipt ||
    !object(proof) ||
    !rows.some((row) =>
      originalReceipt(row, effectId, call.toolUseId, d.argsSeq, tool.definitionFingerprint, proof),
    ) ||
    proof[roles.receipt.target] !== call.args[roles.target] ||
    proof[roles.receipt.body] !== call.args[roles.body]
  )
    return 'unverified'
  return 'verified'
}

/** Replay only owner messages in this physical view. A new imperative starts a new delegation,
 * even if its arguments are byte-identical. A labeled clarification keeps the original event id. */
function deriveAction(
  s: SessionImpl,
  history: ContextHistory | undefined,
  triggerSeq: number,
  ownEffect?: string,
): ActionRequirement | undefined {
  if (!usesLayeredAssembly(s) || !history || !s.turn) return
  const trigger = history.rows.get(triggerSeq)
  if (
    trigger?.origin.incarnation !== history.incarnation ||
    trigger.event.type !== 'user/message' ||
    trigger.event.origin !== 'principal' ||
    trigger.event.trust !== 'trusted'
  )
    return
  const tools = [...s.turn.snapshot.byName.values()].filter((t) => t.source.action || t.meta.outward)
  const rows = [...history.rows.values()]
    .filter((r) => r.origin.incarnation === history.incarnation)
    .map((r) => r.event)
  let mandate: Mandate | undefined
  for (const row of rows) {
    if (
      row.type !== 'user/message' ||
      row.origin !== 'principal' ||
      row.trust !== 'trusted' ||
      !object(row.data) ||
      row.data.kind === 'runtime_context'
    )
      continue
    if (!Array.isArray(row.data.content)) {
      mandate = undefined
      continue
    }
    if (row.actor.role !== 'owner' || row.data.content.length !== 1) {
      const outward = row.data.content.some(
        (b) =>
          object(b) && b.type === 'text' && typeof b.text === 'string' && instruction(row, b.text, tools),
      )
      mandate = outward ? { event: row, tool: undefined, needsOwner: true, fields: {} } : undefined
      continue
    }
    const block = row.data.content[0]
    if (!object(block) || block.type !== 'text' || typeof block.text !== 'string') {
      mandate = undefined
      continue
    }
    const next = instruction(row, block.text, tools)
    if (next) {
      const role = next.tool?.source.action
      mandate = { ...next, originalTarget: role ? next.fields[role.target] : null }
    } else if (
      mandate &&
      row.actor.id === mandate.event.actor.id &&
      row.actor.org === mandate.event.actor.org &&
      clarification(mandate, block.text)
    )
      continue
    else mandate = undefined
  }
  if (!mandate) return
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
  const inputStamp = s.admittedInputStamp
  const inboxChangedDuringFreeze = (s.state.registers.inbox.get(s.lane)?.seq ?? 0) > history.cut
  const check = () => {
    history.check()
    if (readName && s.currentTools().resolve(readName)?.definitionFingerprint !== readFingerprint)
      throw new CoreError('E_ENVELOPE', 'The authorized read source changed.')
    if (inboxChangedDuringFreeze || s.admittedInputStamp !== inputStamp)
      throw new Error('Action input changed before verification.')
  }
  return {
    mandate,
    intentKey,
    sourceDigest,
    missing,
    status: effectStatus(rows, mandate, sourceDigest, ownEffect),
    check,
  }
}

export function prepareAction(
  s: SessionImpl,
  history: ContextHistory | undefined,
  output: object,
  triggerSeq: number,
) {
  const req = deriveAction(s, history, triggerSeq)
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
      req.mandate.tool?.definitionFingerprint ?? null,
      req.mandate.fields,
    ]),
  )
}

export function actionBinding(output: object) {
  const req = prepared.get(output)
  return req
    ? {
        binding: bindingDigest(req),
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
  if (!req && !tool.source.action && !tool.meta.outward) return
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
    if (event.seq >= call.argsSeq || event.type !== 'request/header' || !object(event.data)) continue
    const diag = history?.rows.get(event.seq - 1)?.event
    const rows =
      diag?.type === 'x/core/context-breakdown' && diag.origin === 'system' && diag.trust === 'trusted'
        ? (diag.data as ContextBreakdownDiag).diagnostics?.filter(
            (d) => d.requestHash === (event.data as { derived_hash: string }).derived_hash,
          )
        : undefined
    binding = rows?.some((d) => d.decision === 'auth-epoch' && d.reason === history?.authEpoch)
      ? rows.find((d) => d.decision === 'action-binding')?.reason
      : undefined
  }
  const authorized =
    req &&
    binding === bindingDigest(req) &&
    !changedInput &&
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
  if (!tool.source.action && !tool.meta.outward && (!req || readOnly)) return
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
  if (req.mandate.conflict)
    return 'Please confirm a new delegation for the changed fields before any further submission.'
  if (req.status === 'verified' && !req.missing.length)
    return 'Completed. The receipt confirms the destination and exact content.'
  if (req.status === 'unverified')
    return 'Submitted. The final destination and content have not been verified.'
  if (req.status === 'unknown')
    return 'The outcome is unknown. Reconcile the existing action before sending it again.'
  if (req.missing.length) return 'Please specify ' + req.missing.join(', ') + ' for this action.'
  return 'The action has not been submitted.'
}
