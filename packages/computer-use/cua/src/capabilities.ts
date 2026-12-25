import type {
  Call,
  Connection,
  DeviceCapabilities,
  DeviceFeature,
  DeviceInspection,
} from '@agnes/cua-contract'
import { menuPasteSupported, semanticClick, withinScope } from './interaction.js'
import { permitsMethod } from './policy.js'
import {
  type CuaCapabilities,
  type CuaMethod,
  type CuaOperation,
  operationKind,
  Request,
} from './protocol.js'
import {
  type ActionCatalog,
  intersectCapabilities,
  localMethods,
  type SystemInputMethod,
  trustedRules,
  verifyInspection,
} from './provider.js'
import type { TargetFacts } from './review.js'
import { acceptsVariant } from './tool/actions.js'

const local = new Set<CuaMethod>(localMethods)
const methods = Request.anyOf.map((branch) => branch.properties.method.const)
const systemMethods: readonly SystemInputMethod[] = [
  'toggleMouse',
  'mouseMove',
  'click',
  'pressKey',
  'sendKeyEvent',
  'drag',
  'scroll',
]
const keyboard = (m: CuaMethod) => m === 'pressKey' || m === 'sendKeyEvent'
const pointer = (m: CuaMethod) => ['click', 'mouseMove', 'toggleMouse', 'drag', 'scroll'].includes(m)
const dynamic = (m: CuaMethod) => m === 'listActions' || m === 'performAction'

export function readsPixels(op: CuaOperation) {
  return (
    op.method === 'screenshot' ||
    (op.method === 'wait' &&
      (op.params.condition === 'pixels' ||
        (op.params.condition === 'stable' && op.params.source === 'pixels')))
  )
}

function needsFrame(op: CuaOperation) {
  const { method, params } = op
  return (
    readsPixels(op) ||
    (pointer(method) && ('x' in params || 'fromX' in params) && !('relative' in params && params.relative))
  )
}

type CapabilityPolicy = Pick<
  TargetFacts,
  | 'platform'
  | 'locked'
  | 'view'
  | 'readModes'
  | 'destinations'
  | 'admitted'
  | 'allowClipboard'
  | 'allowSystemInput'
  | 'c10'
  | 'maxWay'
  | 'deniedEffects'
  | 'allowSemanticHover'
  | 'allowActivation'
  | 'allowWindowRestore'
  | 'allowUnhide'
>
type DeviceSnapshot = Pick<
  Extract<DeviceInspection, { kind: 'execution' }>,
  'permissions' | 'sessionLocked' | 'inputIsolated' | 'windows' | 'capabilities'
>

export function pixelAccess(facts: Pick<CapabilityPolicy, 'view' | 'readModes' | 'destinations'>) {
  return (
    facts.view === 'vision' &&
    ['vision', 'readPixels', 'publishModel'].every((mode) => facts.readModes.includes(mode)) &&
    facts.destinations.includes('model')
  )
}

// A verified installation can report requestable methods before connecting to
// an application. This projection cannot issue a lease or authorize a dispatch.
export function summarizeCapabilities(
  declared: DeviceCapabilities,
  snapshot: DeviceSnapshot,
  facts: CapabilityPolicy,
  catalog?: ActionCatalog,
) {
  return available(declared, snapshot, facts, catalog).summary
}

export function desktopVerified(platform: CapabilityPolicy['platform'], live: DeviceSnapshot | undefined) {
  return (
    platform !== 'win32' || (live?.windows?.integrity === true && live.windows.interactiveDesktop === true)
  )
}

function available(
  declared: DeviceCapabilities,
  live: DeviceSnapshot | undefined,
  facts: CapabilityPolicy,
  catalog?: ActionCatalog,
  request?: CuaOperation,
) {
  const { platform } = facts
  const supported = live && intersectCapabilities(declared, live.capabilities)
  const desktop = desktopVerified(platform, live)
  const permissions = {
    accessibility: desktop && live?.permissions.accessibility === true,
    screenRecording: desktop && live?.permissions.screenRecording === true,
  }
  const sessionLocked = facts.locked ? true : (live?.sessionLocked ?? null)
  const readable = sessionLocked === false && permissions.accessibility
  const canWrite = readable && live?.inputIsolated === false
  const has = (feature: DeviceFeature) => supported?.features.includes(feature) === true
  // A plain Mac element click can also mean a foreground pointer event.
  // With no such permission, require an AX command from the delivered tree.
  const requireAXPress =
    facts.platform === 'darwin' &&
    facts.maxWay === 'background' &&
    has('semanticClick') &&
    !has('backgroundPointer')
  const targets = (['app', 'window'] as const).filter((key) => supported?.keyboard.includes(key))
  const pixels =
    permissions.screenRecording &&
    pixelAccess(facts) &&
    supported?.methods.includes('screenshot') &&
    facts.admitted.includes('screenshot')
  const admitted = methods.filter((method) => {
    if (!facts.admitted.includes(method)) return false
    if (method === 'getCapabilities') return true
    if (method === 'getActionSchema')
      return declared.methods.includes(method) && trustedRules(catalog, platform)
    if (!readable) return false
    if (local.has(method)) return true
    if (!supported?.methods.includes(method)) return false
    if (operationKind(method) === 'write') {
      // The result has no "unknown" input state. A catalog-only read needs
      // no input probe, but a full summary must not claim a smaller device.
      if ((!request || request.method === 'getCapabilities') && live?.inputIsolated === null)
        throw Error('DESKTOP_UNAVAILABLE')
      if (!canWrite) return false
      if (
        method === 'click' &&
        requireAXPress &&
        (!has('statePages') ||
          !facts.admitted.includes('getState') ||
          !supported.methods.includes('getState'))
      )
        return false
      if (!permitsMethod(method, facts) || !withinScope(method, platform, supported.features, facts))
        return false
    }
    if (method === 'screenshot' && !pixels) return false
    if (dynamic(method) && !has('dynamicActions')) return false
    if ((method === 'sendKeyEvent' || method === 'toggleMouse') && !has('heldInput')) {
      // Losing monitoring blocks new holds. A retained method may still
      // release its original press, checked by lease, route and grant at send.
      if (
        !declared.features.includes('heldInput') ||
        request?.method !== method ||
        request.params.direction !== 'up'
      )
        return false
    }
    if (keyboard(method) && !targets.length) return false
    return true
  })
  const system = systemMethods.filter(
    (method) =>
      (method !== 'scroll' || platform === 'win32') &&
      Array.isArray(facts.c10) &&
      facts.c10.includes(method) &&
      facts.allowSystemInput === true &&
      facts.maxWay === 'system_input' &&
      admitted.includes(method) &&
      supported?.systemInput.includes(method),
  )
  const summary: CuaCapabilities = {
    platform,
    permissions,
    appLevelAccessibility: admitted.includes('getState') && supported?.appLevelAccessibility === true,
    keyboard: admitted.some(keyboard) ? targets : [],
    systemInput: system.length > 0,
    sessionLocked,
    methods: admitted.filter((m) => m !== 'scroll' || supported?.directedScroll || system.includes('scroll')),
    coordinateSpace: 'screenshot-pixels',
    browser: false,
  }
  const options = {
    platform,
    systemInput: system,
    directedScroll: supported?.directedScroll === true,
    expandedState: platform === 'darwin' && has('expandedState'),
    statePages: platform === 'darwin' && has('statePages'),
  }
  return { summary, has, options, requireAXPress }
}

// Target-dependent variants are checked on the original request, never by
// removing all variants of a method or silently changing parameters.
function supports(op: CuaOperation, facts: TargetFacts, scope: ReturnType<typeof available>) {
  const { method, params } = op
  const { summary, has, options } = scope
  if (!summary.methods.includes(method)) return false
  if (
    facts.semanticHover &&
    (method !== 'mouseMove' ||
      facts.platform !== 'darwin' ||
      facts.way !== 'background' ||
      facts.allowSemanticHover === false ||
      !has('semanticHover'))
  )
    return false
  if (facts.platform !== 'darwin' && facts.platform !== 'win32') return false
  if (!acceptsVariant(op, facts.view, { ...options, platform: facts.platform })) return false
  if (method === 'paste') {
    if (params.format === 'html' && !has('html')) return false
    if (facts.way === 'background') return menuPasteSupported(op, facts.platform, has)
    if (facts.way !== 'focus') return false
  }
  if (
    method === 'getState' &&
    'includeMenus' in params &&
    params.includeMenus &&
    (!has('menus') || (!params.windowId && !summary.appLevelAccessibility))
  )
    return false
  if (keyboard(method) && !summary.keyboard.includes('windowId' in params ? 'window' : 'app')) return false
  if (needsFrame(op) && !summary.methods.includes('screenshot')) return false
  if (facts.way === 'background') {
    if (readsPixels(op) && !has('backgroundScreenshot')) return false
    if (keyboard(method) && !has('backgroundKeyboard')) return false
    if (pointer(method) && !facts.semanticHover && !has('backgroundPointer')) {
      return has('semanticClick') && semanticClick(op)
    }
  }
  return true
}

export async function inspectCapabilities(
  conn: Connection,
  call: Call,
  op: CuaOperation,
  facts: TargetFacts,
  signal: AbortSignal,
  catalog?: ActionCatalog,
) {
  const { device, peer } = conn
  if (!device) throw Error('UNAVAILABLE')
  const status = structuredClone(await device.inspect(signal))
  signal.throwIfAborted()
  verifyInspection(facts.platform, device.capabilities, status, peer)
  if (
    status.kind === 'execution' &&
    (status.spec.device !== call.device ||
      status.spec.desktop !== call.desktop ||
      status.spec.helperBuild !== facts.helperBuild ||
      (facts.capabilityRevision !== 'provider' && status.capabilityRevision !== facts.capabilityRevision))
  )
    throw Error('STALE_REVIEW')
  // The reviewer compares the whole returned snapshot on every recheck.
  // Scope only trusted provider revisions, never an explicit revision pin.
  // A capability query and every frame consumer keep the full observation.
  const evidence =
    status.kind === 'execution' &&
    status.nonPixelRevision !== undefined &&
    facts.capabilityRevision === 'provider' &&
    op.method !== 'getCapabilities' &&
    !needsFrame(op)
      ? {
          ...status,
          capabilityRevision: status.nonPixelRevision,
          permissions: { ...status.permissions, screenRecording: null },
          capabilities: {
            ...status.capabilities,
            methods: status.capabilities.methods.filter((name) => name !== 'screenshot'),
            features: status.capabilities.features.filter((name) => name !== 'backgroundScreenshot'),
          },
        }
      : status
  const scope = available(
    device.capabilities,
    evidence.kind === 'execution' ? evidence : undefined,
    facts,
    catalog,
    op,
  )
  if (!supports(op, facts, scope)) {
    if (status.kind === 'execution' && desktopVerified(facts.platform, status))
      throw Error(refusal(op, status))
    throw Error('UNSUPPORTED')
  }
  return {
    status: evidence,
    summary: scope.summary,
    options: scope.options,
    requireAXPress: scope.requireAXPress,
  }
}

function refusal(op: CuaOperation, status: DeviceSnapshot) {
  if (status.sessionLocked === true) return 'SESSION_LOCKED'
  if (status.sessionLocked === null) return 'DESKTOP_UNAVAILABLE'
  const { accessibility, screenRecording } = status.permissions
  const frame = needsFrame(op)
  if (accessibility === false || (frame && screenRecording === false)) return 'PERMISSION_REQUIRED'
  if (accessibility === null || (frame && screenRecording === null)) return 'DESKTOP_UNAVAILABLE'
  if (operationKind(op.method) === 'write') {
    if (status.inputIsolated === true) return 'INPUT_ISOLATED'
    if (status.inputIsolated === null) return 'DESKTOP_UNAVAILABLE'
  }
  return 'UNSUPPORTED'
}
