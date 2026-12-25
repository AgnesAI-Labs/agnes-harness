import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import {
  type CuaProvider,
  digest,
  interactionLevel,
  type interactionLimits,
  interactionPlan,
  localMethods,
  type Ready,
  type RuntimePorts,
  type Subject,
} from '@agnes/cua'
import type { CuaOperation } from '@agnes/cua/protocol'
import type { Call, Connection, Provider } from '@agnes/cua-contract'
import type { ActionReady, ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import { createDesktopExecution, desktopBackend } from './execution.js'
import type { GeometryTarget, TextBody, writeGuard } from './input.js'
import type { MethodDevice, SampleReview } from './method-review.js'

type Identity = Pick<ActionReviewPort, 'instanceId' | 'generation' | 'integrity'>
export interface Prepared {
  limits: ReturnType<typeof interactionLimits>
  mode: MethodDevice['mode']
  allowClipboard: boolean
  device: MethodDevice
  id: ActionReviewCall
  reviewedId: ActionReviewCall
  op: CuaOperation
  geometry: GeometryTarget | undefined
  scope: string
  edit?: TextBody['fields']
  decision?: { id: string; expires: number }
  ordinary: boolean
  revision: number
  deadline: number
  sample: ReturnType<SampleReview['prepare']>
  ready?: ActionReady
  permit?: string
  stage?: Parameters<MethodDevice['invoke']>[5]
  turnSignal?: AbortSignal | undefined
  outputMaxBytes?: number | undefined
  submitted?: string
  finishWrite?: (outcome: 'settled' | 'unresolved') => void
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('STALE_REVIEW')
}

// Unpaired installation and app discovery are Host reads. They cannot acquire a lease.
function discoveryOnly(): Connection {
  const refuse = async (): Promise<never> => {
    throw Error('PAIRING_REQUIRED')
  }
  return { open: refuse, operate: refuse, interrupt: refuse, close: refuse, async dispose() {} }
}

function plan(r: Prepared) {
  return interactionPlan(
    r.op,
    r.device.target.platform,
    r.device.connection?.device?.capabilities.features ?? [],
    r.limits,
  )
}

// String arguments have no generic fallback. Only the registered effect and
// parameter schema can identify a replacement, never the spelling of an action.
function replacementRule(r: Prepared, catalog: CuaProvider['actionCatalog']) {
  const { op } = r
  if (op.method !== 'performAction' || typeof op.params.argument !== 'string') return
  const { target } = r.device
  check(!r.sample && target.platform === 'darwin' && r.edit?.action === 'setValue')
  const rules = catalog?.(target.helperBuild)
  check(
    rules?.platform === target.platform &&
      rules.providerBuild === target.helperBuild &&
      rules.ruleVersion.trim(),
  )
  const { action, argument } = op.params
  const effect = rules.effect?.(action, argument)
  check(
    effect === 'setValue' &&
      equal(rules.lookup(action), {
        type: 'object',
        properties: { argument: { type: 'string' } },
        required: ['argument'],
        additionalProperties: false,
      }) &&
      rules.acceptsArgument?.(action, argument) === true,
  )
  return { effect, revision: rules.ruleVersion } as const
}

function summary(r: Prepared, ready: Extract<Ready, { kind: 'write' }>) {
  const { op, device } = r
  const revision = ready.subjectRevision
  const native = ready.subject.actionBinding?.native
  if (native) {
    check(op.method === 'performAction')
    const { action, elementId, windowId } = op.params
    const quote = (value: string) =>
      JSON.stringify(value).replace(
        /[\p{Cf}\p{Zl}\p{Zp}<>]/gu,
        (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`,
      )
    const text = [
      'Computer Use · 仅本次原生操作，后果可能未知',
      `应用 ${quote(device.label)}`,
      windowId === undefined ? '应用级' : `窗口 ${quote(windowId)}`,
      `控件 ${quote(elementId)}`,
      `动作 ${quote(action)}`,
      `允许影响 ${quote(native.allowedEffect)}`,
      `有效至 ${ready.expiresAt}`,
    ].join(' · ')
    check(text.length <= 512)
    return text
  }
  if (r.sample?.present) return r.sample.summary(revision)
  if (r.edit) return `Computer Use · 本机核对正文 · ${revision}`
  const { way, effect, reopen, semanticHover } = plan(r)
  return [
    interactionLevel[way],
    effect,
    semanticHover ? 'AXHover · 仅展开或恢复控件，不移动系统指针' : undefined,
    reopen ? '允许在无窗口时重新打开，可能新建内容' : undefined,
    device.label,
    op.method === effect ? undefined : op.method,
    'windowId' in op.params ? op.params.windowId : undefined,
    op.method === 'moveWindow'
      ? `(${op.params.x}, ${op.params.y})`
      : op.method === 'resizeWindow'
        ? `${op.params.width} × ${op.params.height}`
        : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 512)
}

export function bindService(
  identity: Identity,
  device: MethodDevice,
  live: () => Prepared,
  writes: ReturnType<typeof writeGuard>,
  actionCatalog?: CuaProvider['actionCatalog'],
) {
  const { owner, target, connection } = device
  const provider: Provider = {
    platform: target.platform,
    async connect(spec, signal) {
      signal.throwIfAborted()
      check(equal(spec, target) && device.current())
      if (connection) {
        check(connection.peer && equal(connection.peer.spec, spec) && connection.device)
        return connection
      }
      check(device.discovery)
      return discoveryOnly()
    },
  }
  function state(call: Call, op?: CuaOperation) {
    const r = live()
    check(r.device === device && call.toolUseId === r.id.toolUseId && (!op || equal(r.op, op)))
    return r
  }
  const targetDigest = (r: Prepared) =>
    digest({ identity: device.identity, request: r.op.params, epoch: device.epoch })
  const modes = (r: Prepared) => (r.id.imageInput ? ['ax', 'vision', 'readPixels', 'publishModel'] : ['ax'])
  const { discovery } = device
  const ports: RuntimePorts = {
    ...(discovery && { discovery: (call: Call) => discovery(state(call).id.imageInput) }),
    async resolveTarget(call, op) {
      const r = state(call, op)
      const impact = plan(r)
      return {
        platform: target.platform,
        backend: desktopBackend(target.platform),
        enabled: device.current(),
        locked: false,
        view: r.id.imageInput ? 'vision' : 'text',
        base: 'allow',
        ...(connection && { identity: device.identity }),
        strong: false,
        mayPersist: false,
        alreadySelected: device.selected === true,
        signedLaunch: device.signedLaunch === true,
        readModes: modes(r),
        destinations: ['model'],
        admitted: [...localMethods, ...(connection?.device?.capabilities.methods ?? [])],
        capabilityRevision: connection ? 'provider' : 0,
        validUntilTick: r.deadline,
        helperBuild: target.helperBuild,
        targetDigest: targetDigest(r),
        way: impact.way,
        ...(impact.semanticHover && { semanticHover: true as const }),
        maxWay: r.limits.maxWay,
        allowActivation: r.limits.allowActivation,
        allowWindowRestore: r.limits.allowWindowRestore,
        allowUnhide: r.limits.allowUnhide,
        allowReopen: impact.reopen,
        existingWindowOnly: !impact.reopen,
        deniedEffects: r.limits.deniedEffects,
        allowClipboard: r.allowClipboard && device.clipboard?.() === true,
        allowSystemInput: false,
      }
    },
    async readGrant(call, app) {
      const r = state(call)
      check(connection && app === device.identity)
      return {
        access: 'granted',
        identity: app,
        revision: r.revision,
        term: { lifetime: 'session', session: owner.session },
        scope: {
          ...(r.mode === 'app'
            ? { mode: 'app', operations: 'all' }
            : { mode: 'step', operations: 'ordinary' }),
          readModes: modes(r),
          destinations: ['model'],
        },
      }
    },
    async verifySubject(call, op, signal) {
      const r = state(call, op)
      const replacement = replacementRule(r, actionCatalog)
      let actionBinding: Subject['actionBinding']
      if (op.method === 'performAction' && !r.sample && target.platform === 'darwin') {
        check(device.resolveAction)
        actionBinding = await device.resolveAction(op, signal)
        check(state(call, op) === r && device.current() && r.revision === device.revision())
        if (actionCatalog) {
          const rules = actionCatalog(target.helperBuild)
          const route = rules.route?.(op.params.action)
          check(
            rules.platform === target.platform &&
              rules.providerBuild === target.helperBuild &&
              rules.ruleVersion === actionBinding.schemaRevision &&
              route &&
              (route === 'native') === !!actionBinding.native,
          )
        }
      }
      if (replacement) check(actionBinding?.schemaRevision === replacement.revision)
      const common = {
        targetDigest: targetDigest(r),
        scopeDigest: r.scope,
        effects: [replacement?.effect ?? plan(r).effect],
      }
      const subject: Subject = r.sample?.present
        ? { ...common, risk: 'outward', evidence: r.sample.evidence }
        : {
            ...common,
            risk: r.ordinary ? 'ordinary' : 'critical',
            ...(actionBinding && { actionBinding }),
            ...(r.edit && { localPreview: true as const }),
          }
      return { kind: 'matched', subject }
    },
    async verifyCommit(call, proof) {
      const r = state(call)
      check(r.permit && r.permit === proof.permit && r.ready?.operationId === proof.operationId)
      delete r.permit
    },
    async catalog(call, op, signal) {
      const r = state(call, op)
      check(r.ready)
      return device.invoke(op, r.id, r.ready.operationId, signal)
    },
    async park(call, record, signal) {
      const r = state(call)
      check(r.op.method === 'handoff')
      const result = await device.invoke(r.op, r.id, record.operationId, signal)
      check(
        result && typeof result === 'object' && 'handoffId' in result && typeof result.handoffId === 'string',
      )
      return { handoffId: result.handoffId }
    },
    async around(call, op, operationId, signal, send) {
      const r = state(call, op)
      if (r.ready?.kind === 'write') {
        check(call.session === r.reviewedId.session)
        if (r.geometry)
          check(
            device.selected &&
              device.strongIdentity &&
              device.signedLaunch &&
              r.geometry.device === device.target.device &&
              r.geometry.desktop === device.target.desktop &&
              r.geometry.app === device.identity,
          )
        r.finishWrite = writes.begin(call.session, r.geometry)
      }
      if (r.sample) {
        await r.sample.invoke(() => send('sample'))
        if (r.sample.present) r.submitted = operationId
      } else {
        const dispatch =
          target.platform === 'darwin' && op.method === 'getState'
            ? () => send(undefined, r.outputMaxBytes)
            : send
        await device.invoke(op, r.id, operationId, signal, dispatch, r.stage, r.turnSignal)
      }
      signal.throwIfAborted()
      state(call, op)
    },
    recordReceipt(call, receipt, failure) {
      const r = state(call)
      check(r.ready?.operationId === receipt.operationId && receipt.epoch === call.cancelEpoch)
      check(connection?.peer?.connection === receipt.connection)
      if (r.sample?.approve || receipt.cleanup !== 'clear') return
      // A fresh review may follow an unsent technical failure. An error
      // string alone cannot release the guard on an attempted write.
      const settled =
        !failure ||
        (receipt.dispatch === 'not_sent' &&
          receipt.effect === 'not_attempted' &&
          [
            'TIMEOUT',
            'USER_BUSY',
            'DESKTOP_QUEUE_TIMEOUT',
            'UNSUPPORTED',
            'STALE_TARGET',
            'WINDOW_NOT_EXPOSED',
          ].includes(failure))
      r.finishWrite?.(settled ? 'settled' : 'unresolved')
      delete r.finishWrite
    },
    async verifySubmission(call, evidence, operationId) {
      const r = state(call)
      check(r.submitted === operationId && r.sample?.present && equal(evidence, r.sample.evidence))
      return {
        sameAction: true,
        uniqueMatch: true,
        conflicting: false,
        proof: 'accepted',
        mayStillSend: false,
      }
    },
  }
  const execution = createDesktopExecution({
    ...identity,
    target,
    provider,
    ports,
    // The packaged Host checks the canonical mount and release grant before
    // providing this binding. Require that live authority on every use.
    published(view) {
      const r = live()
      return (
        r.device === device &&
        device.current() &&
        view.activation === identity.integrity &&
        view.epoch === owner.cancelEpoch
      )
    },
    current(call) {
      return !!state(call)
    },
    async requestAccess() {
      return false
    },
    summary: (call, ready) => summary(state(call), ready),
    async issue(call, proof, signal) {
      const r = state(call)
      if (r.edit) check(r.decision && r.decision.id === proof.decisionId)
      if (r.sample?.approve) await r.sample.approve(proof.decisionId, signal)
      check(state(call) === r && !r.permit)
      r.permit = randomUUID()
      return r.permit
    },
    bind(id) {
      const r = live()
      const { session, lane, actor, profile, generation, definitionFingerprint: fingerprint } = owner
      check(id === r.id)
      return {
        call: { ...owner, toolUseId: id.toolUseId },
        view: {
          session,
          lane,
          actor,
          profile,
          generation,
          fingerprint,
          incarnation: identity.instanceId,
          activation: identity.integrity,
          epoch: owner.cancelEpoch,
        },
      }
    },
  })
  return { device, ...execution }
}
