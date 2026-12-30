import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import {
  type ActionBinding,
  type Backend,
  type Call,
  type Connection,
  type GrantOptions,
  type GrantScope,
  type GrantState,
  type Handoff,
  type Platform,
  policyVersion,
  type Way,
} from '@agnes/cua-contract'
import { inspectCapabilities, pixelAccess, readsPixels } from './capabilities.js'
import { isAXAdjustment } from './interaction.js'
import {
  type Approval,
  accessFor,
  approvalFor,
  grantForMode,
  grantOptions,
  permitsInteraction,
  permitsMethod,
  type Risk,
  type SendFacts,
} from './policy.js'
import {
  actionResults,
  type CuaCapabilities,
  type CuaMethod,
  type CuaOperation,
  type CuaResult,
  operationKind,
  routesTo,
  validateActionResult,
} from './protocol.js'
import {
  type ActionCatalog,
  type NativeActionScope,
  type SystemInputMethod,
  trustedRules,
} from './provider.js'

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    )
  return JSON.stringify(value)
}
export function digest(value: unknown) {
  return createHash('sha256').update(canonical(value)).digest('hex')
}
export function check(ok: unknown, code = 'STALE_REVIEW'): asserts ok {
  if (!ok) throw new Error(code)
}

export type Profile = { platform: Platform; backends: readonly Backend[] }

// The Mac helper keeps the last screenshot's coordinate mapping for one
// slow inference. Pixel bytes and authorization for writes expire separately.
export const macScreenshotReviewMs = 90_000
export type CatalogOperation = CuaOperation<'getCapabilities' | 'listApps' | 'findApps'>
export function isCatalog(op: CuaOperation): op is CatalogOperation {
  return routesTo(op, 'summary') || routesTo(op, 'catalog')
}

export type TargetFacts = Readonly<{
  platform: Platform
  backend: Backend
  enabled: boolean
  locked: boolean
  view: 'text' | 'vision'
  base: 'allow' | 'default_ask' | 'ask' | 'deny'
  identity?: string
  alreadySelected?: boolean
  /** The paired launcher itself requires a dedicated once-only approval. */
  signedLaunch?: boolean
  strong: boolean
  mayPersist: boolean
  readModes: readonly string[]
  destinations: readonly string[]
  admitted: readonly string[]
  /** A paired provider may own the revision. Its verified status is pinned on prepare and rechecked. */
  capabilityRevision: number | 'provider'
  helperBuild: string
  targetDigest: string
  way: Way
  semanticHover?: true
  maxWay: Way
  allowClipboard: boolean
  allowSystemInput: boolean
  allowActivation?: boolean
  allowWindowRestore?: boolean
  allowUnhide?: boolean
  fieldWrite?: string
  allowReopen?: boolean
  existingWindowOnly?: boolean
  allowSemanticHover?: boolean
  deniedEffects?: readonly string[]
  /** Independently accepted system mechanisms for this platform and build. */
  desktopInputPreference?: boolean
  c10?: readonly SystemInputMethod[]
  validUntilTick?: number
}>
export type SendEvidence = Readonly<{
  account?: string
  submit: string
  destinationDigest: string
  contentDigest: string
  contentRevision: number
  fieldsDigest: string
  baseline: string
}>
export type Subject = Readonly<
  {
    scopeDigest: string
    targetDigest: string
    actionBinding?: ActionBinding & { readonly native?: NativeActionScope }
    /** Verified semantic effects, never raw action names from the element. */
    effects: readonly string[]
    /** Private edit content is available for a required one-use decision. */
    localPreview?: true
  } & (
    | { risk: 'outward'; evidence: SendEvidence }
    | { risk: Exclude<Risk, 'outward' | 'unknown' | 'blocked'> }
  )
>

type Verification = { kind: 'matched'; subject: Subject } | { kind: 'ambiguous' | 'unknown' | 'sensitive' }
export type Commit = Readonly<{
  reviewId: string
  subjectRevision: string
  operationId: string
  generation: string
  cancelEpoch: number
  effectId: string
  actionId: string
  intentSeq: string
  attempt: number
  permit: string
  decisionId?: string
}>
export interface SchemaPorts {
  /** Re-read the trusted build and rules at review and commit, never from tool arguments. */
  actionCatalog?(): ActionCatalog | undefined
  verifyCommit(call: Call, proof: Commit, signal: AbortSignal): Promise<void>
}

export interface RuntimePorts extends SchemaPorts {
  /** For a separately injected transport, bind inspection to that exact object.
   * A provider-owned connection always supplies its own peer and declarations. */
  readonly binding?: Required<Pick<Connection, 'peer' | 'device'>> & { readonly transport: Connection }
  /** Verified installation metadata only. It cannot be used as execution evidence. */
  discovery?(call: Call, signal: AbortSignal): CuaCapabilities
  /** Resolve session-owned handles, baselines, focus and the allowed interaction for this exact call. */
  resolveTarget(call: Call, op: CuaOperation, signal: AbortSignal): Promise<TargetFacts>
  readGrant(call: Call, identity: string, signal: AbortSignal): Promise<GrantState>
  /** Verify content authorization, receiver, effects and risk using independent Host evidence. */
  verifySubject(call: Call, op: CuaOperation, signal: AbortSignal): Promise<Verification>
  catalog(call: Call, op: CatalogOperation, signal: AbortSignal): Promise<unknown>
  park(call: Call, handoff: Handoff, signal: AbortSignal): Promise<{ handoffId: string }>
  verifySubmission?(
    call: Call,
    evidence: SendEvidence,
    operationId: string,
    signal: AbortSignal,
  ): Promise<SendFacts>
  /** Scoped platform preparation, publication and readback around the one permitted send. */
  around?(
    call: Call,
    op: CuaOperation,
    operationId: string,
    signal: AbortSignal,
    send: (destination?: 'sample', stateBytes?: number) => Promise<CuaResult<CuaMethod>>,
  ): Promise<unknown>
  /** Optional consent-checked Host evidence. This may never issue another device operation. */
  record?(call: Call, operationId: string, phase: 'before' | 'after', signal: AbortSignal): Promise<void>
}
export type Access = {
  kind: 'access'
  identity: string
  grantRevision: number
  subjectRevision: string
  scope: GrantScope
  options: GrantOptions
}
export type Ready = {
  reviewId: string
  operationId: string
  subjectRevision: string
  expiresAt: string
  method: CuaMethod
} & ({ kind: 'read' | 'handoff' } | { kind: 'write'; approval: Approval; subject: Subject })
export type Review = Access | Ready | { kind: 'deny'; code: string }
export type Pending = {
  call: Call
  op: CuaOperation
  facts: TargetFacts
  device:
    | Awaited<ReturnType<typeof inspectCapabilities>>
    | { status: undefined; summary: CuaCapabilities | null }
  grantRevision: number
  ready: Ready
  deadline: number
}
export type Reviewed =
  | Pending
  | {
      call: Call
      op: CuaOperation<'getActionSchema'>
      ready: Ready
      deadline: number
      schema: ReturnType<typeof resolveSchema>
    }

function resolveSchema(ports: SchemaPorts, platform: Platform, op: CuaOperation<'getActionSchema'>) {
  const catalog = ports.actionCatalog?.()
  check(trustedRules(catalog, platform), 'UNSUPPORTED')
  const { providerBuild, ruleVersion } = catalog
  return { platform, providerBuild, ruleVersion, value: actionSchema(catalog, op.params.action) }
}

export function actionSchema(catalog: ActionCatalog, action: string) {
  const result = catalog.lookup(action)
  check(result, 'UNSUPPORTED')
  const value = validateActionResult<'getActionSchema'>(
    { method: 'getActionSchema', params: { action } },
    result,
  )
  const argument = value.properties.argument
  check(
    value.required.length
      ? !!Object.keys(argument).length && !Object.hasOwn(argument, 'not')
      : equal(argument, { not: {} }),
    'INVALID_RESULT',
  )
  return structuredClone(value)
}

function coversTarget(grant: GrantState, facts: TargetFacts) {
  if (grant.access !== 'granted') return false
  const { term, scope } = grant
  return (
    (term.lifetime === 'session' || (term.lifetime === 'persistent' && facts.strong && facts.mayPersist)) &&
    Array.isArray(scope.readModes) &&
    Array.isArray(scope.destinations) &&
    facts.readModes.every((mode) => scope.readModes.includes(mode)) &&
    facts.destinations.every((dest) => scope.destinations.includes(dest))
  )
}

export type RecheckStage = 'review' | 'scope' | 'send'

export async function permitted(
  p: Pending,
  ports: RuntimePorts,
  signal: AbortSignal,
  stage: RecheckStage = 'send',
) {
  signal.throwIfAborted()
  const { call, facts } = p
  if (!facts.identity) return
  const grant = await ports.readGrant(call, facts.identity, signal)
  signal.throwIfAborted()
  const access = accessFor(call.permissionMode, facts.identity, grant, call.session)
  // A changed review can be renewed. Losing authority at send or publication is a refusal.
  check(access === 'granted', access === 'denied' || stage === 'send' ? 'DENIED' : 'STALE_REVIEW')
  check(coversTarget(grant, facts), stage === 'send' ? 'DENIED' : 'BLOCKED')
  check(grant.revision === p.grantRevision, stage === 'send' ? 'DENIED' : 'STALE_REVIEW')
}

// Check the effects resolved by the trusted target verifier as well as the
// requested gesture. An action label is not evidence of its effect.
function verifyEffects(op: CuaOperation, facts: TargetFacts, subject: Subject) {
  check(Array.isArray(subject.effects) && subject.effects.length > 0, 'UNVERIFIED')
  const effects = new Set([op.method, ...subject.effects])
  for (const effect of effects) {
    if (effect === 'outward') {
      check(subject.risk === 'outward', 'UNVERIFIED')
      continue
    }
    check(
      typeof effect === 'string' &&
        Object.hasOwn(actionResults, effect) &&
        operationKind(effect as CuaMethod) === 'write' &&
        facts.admitted.includes(effect) &&
        permitsMethod(effect as CuaMethod, facts),
      'BLOCKED',
    )
    if (['moveWindow', 'resizeWindow', 'minimizeWindow', 'restoreWindow', 'closeWindow'].includes(effect))
      check(facts.way === 'restore' || facts.way === 'focus', 'BLOCKED')
    if (effect === 'activate') check(facts.way === 'focus', 'BLOCKED')
    if (effect === op.method) continue
    if (effect === 'setValue' && op.method === 'performAction') {
      if (isAXAdjustment(op.params.action)) {
        check(
          facts.platform === 'darwin' && subject.actionBinding && !Object.hasOwn(op.params, 'argument'),
          'UNVERIFIED',
        )
        continue
      }
      const value = op.params.argument
      if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) continue
    }
    if (effect === 'typeText' || effect === 'paste' || effect === 'setValue')
      check(subject.localPreview === true, 'UNVERIFIED')
  }
  const binding = subject.actionBinding
  if (binding && Object.hasOwn(binding, 'native')) {
    const scope = binding.native
    check(
      op.method === 'performAction' &&
        facts.platform === 'darwin' &&
        !Object.hasOwn(op.params, 'argument') &&
        subject.risk === 'critical' &&
        !subject.localPreview &&
        effects.size === 1 &&
        typeof binding.schemaRevision === 'string' &&
        binding.schemaRevision.trim().length > 0 &&
        scope &&
        [binding.actionRef, scope.installation, scope.version, scope.process].every(
          (id) => typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id),
        ) &&
        typeof scope.allowedEffect === 'string' &&
        scope.allowedEffect.trim().length > 0 &&
        !/[\p{C}\p{Zl}\p{Zp}]/u.test(scope.allowedEffect),
      'UNVERIFIED',
    )
  }
  if (subject.localPreview) check(subject.risk === 'critical', 'BLOCKED')
  const reopen = op.method === 'show' && !('windowId' in op.params) && facts.allowReopen === true
  if (subject.risk === 'outward') {
    check(!facts.deniedEffects?.includes('outward'), 'BLOCKED')
    check(!effects.has('closeWindow') && !effects.has('paste') && !reopen, 'BLOCKED')
  }
  return {
    effects,
    native: !!binding?.native,
    systemInputEnabled:
      facts.desktopInputPreference === true && facts.allowSystemInput && facts.way === 'system_input',
    fieldConfirmation: !!facts.fieldWrite,
    localPreview: !!subject.localPreview,
    reopen,
    restricted: !!facts.deniedEffects?.length,
  }
}

export function createReviewer(
  ports: SchemaPorts | RuntimePorts,
  now: () => number,
  profile: Profile,
  conn?: Connection,
) {
  async function resolve(call: Call, op: CuaOperation, signal: AbortSignal) {
    check(conn && 'resolveTarget' in ports, 'UNSUPPORTED')
    const facts = structuredClone(await ports.resolveTarget(call, op, signal))
    signal.throwIfAborted()
    check(profile.platform === facts.platform && profile.backends.includes(facts.backend), 'UNSUPPORTED')
    check(
      facts.enabled &&
        (!facts.locked || op.method === 'getCapabilities') &&
        ['allow', 'default_ask', 'ask'].includes(facts.base) &&
        facts.targetDigest &&
        facts.helperBuild &&
        ((facts.capabilityRevision === 'provider' && conn.peer && conn.device) ||
          (typeof facts.capabilityRevision === 'number' &&
            Number.isSafeInteger(facts.capabilityRevision) &&
            facts.capabilityRevision >= 0)),
      'BLOCKED',
    )
    check(facts.admitted.includes(op.method), 'UNSUPPORTED')
    // The candidate has already passed structural validation. Session exclusions
    // precede probing, while device-specific refusals remain UNSUPPORTED.
    check(facts.view === 'vision' || (facts.view === 'text' && !readsPixels(op)), 'INVALID_REQUEST')
    if ('useSystemInput' in op.params)
      check(
        facts.allowSystemInput === true && (op.method !== 'scroll' || facts.platform === 'win32'),
        'INVALID_REQUEST',
      )
    check(permitsInteraction(op, facts), 'BLOCKED')
    if (readsPixels(op)) check(pixelAccess(facts), 'BLOCKED')
    return facts
  }

  async function inspectDevice(call: Call, op: CuaOperation, facts: TargetFacts, signal: AbortSignal) {
    check(conn && 'resolveTarget' in ports, 'UNSUPPORTED')
    const device =
      isCatalog(op) && ports.discovery
        ? { status: undefined, summary: ports.discovery(call, signal) }
        : await inspectCapabilities(
            conn,
            call,
            op,
            facts,
            signal,
            op.method === 'getCapabilities' ? ports.actionCatalog?.() : undefined,
          )
    check(device.summary.methods.includes(op.method), 'UNSUPPORTED')
    if (facts.validUntilTick !== undefined) check(now() < facts.validUntilTick, 'STALE_TARGET')
    return device
  }

  async function inspect(call: Call, op: CuaOperation, signal: AbortSignal) {
    check('resolveTarget' in ports, 'UNSUPPORTED')
    const facts = await resolve(call, op, signal)
    // Unbound capability reads have no device grant to approve. Bind the
    // caller and target facts here and sample the live summary once at dispatch.
    if (!facts.identity && op.method === 'getCapabilities' && ports.discovery) {
      check(facts.base !== 'ask', 'BLOCKED')
      return { facts, device: { status: undefined, summary: null }, grantRevision: 0 }
    }
    const device = await inspectDevice(call, op, facts, signal)
    if (!facts.identity) {
      check(isCatalog(op) && facts.base !== 'ask', 'BLOCKED')
      return { facts, device, grantRevision: 0 }
    }
    check(![...facts.readModes, ...facts.destinations].includes('historyScreenshots'), 'BLOCKED')
    const grant = await ports.readGrant(call, facts.identity, signal)
    signal.throwIfAborted()
    check(Number.isSafeInteger(grant.revision) && grant.revision >= 0)
    const access = accessFor(call.permissionMode, facts.identity, grant, call.session)
    check(access !== 'denied', 'DENIED')
    if (access === 'missing') {
      check(facts.base !== 'ask', 'BLOCKED')
      const scope: GrantScope = {
        readModes: facts.readModes,
        destinations: facts.destinations,
        ...grantForMode(call.permissionMode),
      }
      const options = grantOptions(facts.strong, facts.mayPersist)
      const card = { identity: facts.identity, grantRevision: grant.revision, scope, options }
      const accessReview: Access = {
        kind: 'access',
        ...card,
        subjectRevision: digest({ call, ...card, device, policyVersion }),
      }
      return { facts, device, grantRevision: grant.revision, accessReview }
    }
    check(coversTarget(grant, facts), 'BLOCKED')
    return { facts, device, grantRevision: grant.revision }
  }

  async function assess(call: Call, op: CuaOperation, facts: TargetFacts, signal: AbortSignal) {
    const kind = operationKind(op.method)
    if (kind !== 'write') {
      check(facts.base !== 'ask', 'BLOCKED')
      return { kind } as const
    }
    check('verifySubject' in ports, 'UNSUPPORTED')
    const verified = await ports.verifySubject(call, op, signal)
    signal.throwIfAborted()
    if (verified.kind === 'ambiguous') throw Error('AMBIGUOUS')
    if (verified.kind === 'sensitive') throw Error('SENSITIVE')
    check(verified.kind === 'matched', 'UNVERIFIED')
    const subject = structuredClone(verified.subject)
    check(subject.targetDigest === facts.targetDigest && subject.scopeDigest)
    check(subject.risk === 'ordinary' || subject.risk === 'critical' || subject.risk === 'outward', 'BLOCKED')
    if (subject.risk === 'outward') {
      const e = subject.evidence
      check(
        e?.submit &&
          e.destinationDigest &&
          e.contentDigest &&
          e.fieldsDigest &&
          e.baseline &&
          Number.isSafeInteger(e.contentRevision) &&
          e.contentRevision >= 0,
        'UNVERIFIED',
      )
    }
    const verifiedEffects = verifyEffects(op, facts, subject)
    const approval = approvalFor(call.permissionMode, subject.risk, op, facts, verifiedEffects)
    check(facts.base !== 'ask' || approval !== 'covered', 'BLOCKED')
    return { kind, subject, approval } as const
  }
  function issue(deadline: number) {
    const remaining = deadline - now()
    check(remaining > 0)
    return {
      reviewId: randomUUID(),
      operationId: randomUUID(),
      expiresAt: new Date(Date.now() + remaining).toISOString(),
    }
  }
  async function review(call: Call, op: CuaOperation, signal: AbortSignal): Promise<Access | Reviewed> {
    const limit =
      now() + (profile.platform === 'darwin' && op.method === 'screenshot' ? macScreenshotReviewMs : 30_000)
    if (routesTo(op, 'schema')) {
      const schema = resolveSchema(ports, profile.platform, op)
      const ids = issue(limit)
      const ready: Ready = {
        ...ids,
        kind: 'read',
        method: op.method,
        subjectRevision: digest({ policyVersion, call, op, schema, ids }),
      }
      return { call, op, ready, deadline: limit, schema }
    }
    const { facts, device, grantRevision, accessReview } = await inspect(call, op, signal)
    const deadline = Math.min(limit, facts.validUntilTick ?? limit)
    if (accessReview) return accessReview
    const decision = await assess(call, op, facts, signal)
    const ids = issue(deadline)
    const ready: Ready = {
      ...ids,
      ...decision,
      method: op.method,
      subjectRevision: digest({ policyVersion, call, op, facts, device, grantRevision, decision, ids }),
    }
    return { call, op, facts, device, grantRevision, ready, deadline }
  }
  async function recheck(p: Reviewed, signal: AbortSignal, stage: RecheckStage = 'review') {
    signal.throwIfAborted()
    check(now() < p.deadline)
    if ('schema' in p) {
      check(equal(resolveSchema(ports, profile.platform, p.op), p.schema))
      signal.throwIfAborted()
      check(now() < p.deadline)
      return
    }
    check('resolveTarget' in ports, 'UNSUPPORTED')
    const { call, op } = p
    const facts = await resolve(call, op, signal)
    // Observation freshness may be renewed for the same receiver and authorized effects.
    check(equal({ ...facts, validUntilTick: undefined }, { ...p.facts, validUntilTick: undefined }))
    if (stage !== 'scope' && p.device.summary !== null)
      check(equal(await inspectDevice(call, op, facts, signal), p.device))
    await permitted(p, ports, signal, stage)
    if (stage !== 'scope' && p.ready.kind === 'write') {
      const decision = await assess(call, op, facts, signal)
      check(equal({ ...p.ready, ...decision }, p.ready))
      // Resolving a live action can await the provider. Its grant must still cover this write.
      await permitted(p, ports, signal, stage)
    }
    signal.throwIfAborted()
    check(now() < p.deadline)
    if (facts.validUntilTick !== undefined) check(now() < facts.validUntilTick, 'STALE_TARGET')
  }
  return { review, recheck }
}
