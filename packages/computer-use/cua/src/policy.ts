import {
  desktopDefaults,
  type GrantOptions,
  type GrantState,
  type GrantTerm,
  type Mode,
  type Ref,
  type Way,
} from '@agnes/cua-contract'
import { isInputRelease } from './interaction.js'
import type { CuaMethod, CuaOperation } from './protocol.js'

export type Risk = 'ordinary' | 'outward' | 'critical' | 'unknown' | 'blocked'
export type Approval = 'covered' | 'human_once' | 'outward_once'
export type SendFacts = Readonly<{
  sameAction: boolean
  uniqueMatch: boolean
  conflicting: boolean
  proof: 'accepted' | 'final_rejection' | 'no_dispatch' | 'local_echo' | 'none'
  mayStillSend: boolean
}>

// 预选项只用于显示。用户作出选择后，Host 再查验身份和策略，绑定会话。
export function grantOptions(
  strong: boolean,
  policyAllows: boolean,
  preferred: GrantTerm['lifetime'] = desktopDefaults.defaultAppLifetime,
): GrantOptions {
  const canPersist = strong && policyAllows
  return { canPersist, selected: canPersist ? preferred : 'session' }
}
export function selectedTerm(
  options: GrantOptions,
  choice: GrantTerm['lifetime'] | 'deny',
  session: Ref,
): GrantTerm | undefined {
  if (choice === 'session') return { lifetime: 'session', session }
  if (choice === 'persistent' && options.canPersist) return { lifetime: 'persistent' }
  return undefined
}
export function isMode(raw: unknown): raw is Mode {
  return raw === 'app' || raw === 'step'
}
export function parseMode(raw: unknown): Mode {
  if (raw === undefined) return 'app'
  if (isMode(raw)) return raw
  throw new Error('INVALID_MODE')
}
export function grantForMode(mode: Mode) {
  if (mode === 'app') return { mode, operations: 'all' } as const
  if (mode === 'step') return { mode, operations: 'ordinary' } as const
  throw new Error('INVALID_MODE')
}
export function accessFor(mode: Mode, identity: Ref, grant: GrantState, session: Ref): GrantState['access'] {
  if (grant.access !== 'granted') return grant.access
  if (grant.identity !== identity || grant.scope.mode !== mode) return 'missing'
  if (grant.term.lifetime === 'session' && grant.term.session !== session) return 'missing'
  return grant.scope.operations === grantForMode(mode).operations ? 'granted' : 'missing'
}

type VerifiedEffects = Readonly<{
  effects: ReadonlySet<string>
  native: boolean
  systemInputEnabled?: boolean
  fieldConfirmation?: boolean
  localPreview: boolean
  reopen: boolean
  restricted: boolean
}>

const modeApproval = {
  app: () => 'covered',
  step: (op, selected) => (selected || isInputRelease(op) ? 'covered' : 'human_once'),
} satisfies Record<Mode, (op: CuaOperation, selected: boolean) => Approval>

// Runtime always supplies verified effects. A standalone classification
// without a subject can only account for the direct operation.
export function approvalFor(
  mode: Mode,
  risk: Exclude<Risk, 'unknown' | 'blocked'>,
  op: CuaOperation,
  target?: { alreadySelected?: boolean; signedLaunch?: boolean },
  verified?: VerifiedEffects,
): Approval {
  if (risk === 'outward') return 'outward_once'
  const effects = verified?.effects ?? new Set([op.method])
  // Restricted gestures with no proven consequence need a one-shot decision.
  const restrictedGesture =
    verified?.restricted &&
    (op.method === 'invoke' ||
      op.method === 'click' ||
      op.method === 'drag' ||
      (op.method === 'performAction' && effects.size === 1))
  if (
    verified?.native ||
    verified?.fieldConfirmation ||
    verified?.reopen ||
    restrictedGesture ||
    (verified?.localPreview && op.method !== 'typeText' && op.method !== 'setValue') ||
    effects.has('paste') ||
    effects.has('closeWindow') ||
    (op.method === 'launchApp' && !target?.signedLaunch) ||
    ('useSystemInput' in op.params && op.params.useSystemInput && !verified?.systemInputEnabled)
  )
    return 'human_once'
  const selected = op.method === 'getApp' && target?.alreadySelected === true && risk === 'ordinary'
  return modeApproval[mode](op, selected)
}

const impact: Record<Way, number> = { background: 0, restore: 1, focus: 2, system_input: 3 }
export function defaultMaxWay(systemEnabled: boolean): Way {
  return systemEnabled === true ? 'system_input' : 'focus'
}

type MethodAccess = {
  allowClipboard: boolean
  allowActivation?: boolean
  allowWindowRestore?: boolean
  allowUnhide?: boolean
  deniedEffects?: readonly string[]
}
export function permitsMethod(method: CuaMethod, facts: MethodAccess) {
  if (facts.deniedEffects?.includes(method)) return false
  if (method === 'activate') return facts.allowActivation === true
  if (method === 'paste') return facts.allowClipboard === true
  if (method === 'show' || method === 'restoreWindow')
    return (
      facts.allowWindowRestore === true &&
      !facts.deniedEffects?.includes('restoreWindow') &&
      (method !== 'show' || facts.allowUnhide === true)
    )
  return true
}

export function permitsInteraction(
  op: CuaOperation,
  facts: MethodAccess & {
    way: Way
    maxWay: Way
    allowSystemInput: boolean
    allowReopen?: boolean
    existingWindowOnly?: boolean
  },
) {
  if (!permitsMethod(op.method, facts)) return false
  const system = 'useSystemInput' in op.params && op.params.useSystemInput === true
  if (op.method === 'activate' && facts.way !== 'focus') return false
  if (op.method === 'restoreWindow' || op.method === 'show') {
    if (facts.way !== 'restore' && facts.way !== 'focus') return false
    if (
      op.method === 'show' &&
      !('windowId' in op.params) &&
      facts.existingWindowOnly !== true &&
      facts.allowReopen !== true
    )
      return false
  }
  return (
    impact[facts.way] <= impact[facts.maxWay] &&
    system === (facts.way === 'system_input') &&
    (!system || facts.allowSystemInput === true)
  )
}

export type InputState = Readonly<{
  stopped: boolean
  cleanupUncertain: boolean
  dispatchUncertain: boolean
  observationReliable: boolean
  targetChanged: boolean
  userTookOver: boolean
  pointerOverConflict: boolean
  waitingForQuiet: boolean
  needsRefresh: boolean
}>
export type Gate = 'isolate' | 'verify' | 'stop' | 'handoff' | 'revalidate' | 'yield' | 'dispatch'
export function arbitrate(x: InputState): Gate {
  // 紧急停止和释放归独立控制通道。这里永远不能重新派发在途动作。
  if (x.cleanupUncertain) return 'isolate'
  if (x.dispatchUncertain) return 'verify'
  if (x.stopped) return 'stop'
  if (!x.observationReliable || x.userTookOver || x.targetChanged) return 'handoff'
  if (x.pointerOverConflict || x.waitingForQuiet) return 'yield'
  if (x.needsRefresh) return 'revalidate'
  return 'dispatch'
}
export function verifySend(f: SendFacts): 'confirmed' | 'not_applied' | 'local_echo' | 'uncertain' {
  if (!f.sameAction || f.conflicting) return 'uncertain'
  if (f.proof === 'no_dispatch' && !f.mayStillSend) return 'not_applied'
  if (!f.uniqueMatch) return 'uncertain'
  if (f.proof === 'accepted' && !f.mayStillSend) return 'confirmed'
  if (f.proof === 'final_rejection' && !f.mayStillSend) return 'not_applied'
  if (f.proof === 'local_echo') return 'local_echo'
  return 'uncertain'
}
