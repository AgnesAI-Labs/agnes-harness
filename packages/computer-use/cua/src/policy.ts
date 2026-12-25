import {
  desktopDefaults,
  type GrantOptions,
  type GrantState,
  type GrantTerm,
  type Mode,
  type Ref,
  type Way,
} from '@agnes/cua-contract'
import type { CuaOperation } from './protocol.js'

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
export function parseMode(raw: unknown): Mode {
  if (raw === undefined) return 'app'
  if (raw === 'app' || raw === 'step') return raw
  throw new Error('INVALID_MODE')
}
export function accessFor(mode: Mode, identity: Ref, grant: GrantState, session: Ref): GrantState['access'] {
  if (grant.access !== 'granted') return grant.access
  if (grant.identity !== identity || grant.scope.mode !== mode) return 'missing'
  if (grant.term.lifetime === 'session' && grant.term.session !== session) return 'missing'
  return grant.scope.operations === (mode === 'app' ? 'all' : 'ordinary') ? 'granted' : 'missing'
}

export function approvalFor(
  mode: Mode,
  risk: Exclude<Risk, 'unknown' | 'blocked'>,
  op: CuaOperation,
  target?: { alreadySelected?: boolean; signedLaunch?: boolean },
): Approval {
  if (risk === 'outward') return 'outward_once'
  if (op.method === 'getApp' && target?.alreadySelected && risk === 'ordinary') return 'covered'
  if (
    op.method === 'paste' ||
    op.method === 'closeWindow' ||
    (op.method === 'launchApp' && !target?.signedLaunch) ||
    ('useSystemInput' in op.params && op.params.useSystemInput)
  )
    return 'human_once'
  const release =
    (op.method === 'sendKeyEvent' || op.method === 'toggleMouse') && op.params.direction === 'up'
  return mode === 'step' && !release ? 'human_once' : 'covered'
}

const impact: Record<Way, number> = { background: 0, restore: 1, focus: 2, system_input: 3 }
export function defaultMaxWay(systemEnabled: boolean): Way {
  return systemEnabled === true ? 'system_input' : 'focus'
}

export function permitsInteraction(
  op: CuaOperation,
  facts: {
    way: Way
    maxWay: Way
    allowSystemInput: boolean
    allowClipboard: boolean
    allowActivation?: boolean
    allowWindowRestore?: boolean
    allowUnhide?: boolean
    allowReopen?: boolean
    existingWindowOnly?: boolean
  },
) {
  const system = 'useSystemInput' in op.params && op.params.useSystemInput === true
  if (op.method === 'activate' && (facts.way !== 'focus' || facts.allowActivation !== true)) return false
  if (op.method === 'restoreWindow' || op.method === 'show') {
    if ((facts.way !== 'restore' && facts.way !== 'focus') || facts.allowWindowRestore !== true) return false
    if (
      op.method === 'show' &&
      (facts.allowUnhide !== true ||
        (!('windowId' in op.params) && facts.existingWindowOnly !== true && facts.allowReopen !== true))
    )
      return false
  }
  return (
    impact[facts.way] <= impact[facts.maxWay] &&
    system === (facts.way === 'system_input') &&
    (!system || facts.allowSystemInput === true) &&
    (op.method !== 'paste' || facts.allowClipboard === true)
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
