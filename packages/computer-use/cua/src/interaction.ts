import type { Way } from '@agnes/cua-contract'
import type { CuaMethod, CuaOperation } from './protocol.js'

export const interactionLevel = { background: 'L4', restore: 'L3', focus: 'L2', system_input: 'L1' } as const

// Supplied only by the trusted mount, never by a tool argument or page text.
export type InteractionConstraints = Readonly<{
  maxWay?: 'focus' | 'background'
  deniedEffects?: readonly string[]
  allowReopen?: boolean
  allowSemanticHover?: boolean
}>

export function isInputRelease(op: CuaOperation) {
  return (op.method === 'toggleMouse' || op.method === 'sendKeyEvent') && op.params.direction === 'up'
}

export function isAXAdjustment(action: string) {
  return action === 'AXIncrement' || action === 'AXDecrement'
}

// These are protocol aliases, independent of labels and user prose.
function effectOf(op: CuaOperation, denied: readonly string[]): CuaMethod | undefined {
  switch (op.method) {
    case 'performAction': {
      const { action, argument } = op.params
      if (action === 'AXRaise') return 'activate'
      if (isAXAdjustment(action)) return 'setValue'
      if (action === 'Window.Close') return 'closeWindow'
      if (action === 'AXWindow.AXMinimized.Set' && typeof argument === 'boolean')
        return argument ? 'minimizeWindow' : 'restoreWindow'
      if (action === 'AXWindow.AXPosition.Set' || action === 'Transform.Move') return 'moveWindow'
      if (action === 'AXWindow.AXSize.Set' || action === 'AXZoomWindow' || action === 'Transform.Resize')
        return 'resizeWindow'
      if (action === 'AXTextArea.AXSelectedTextRange.Set' || action === 'AXTextField.AXSelectedTextRange.Set')
        return 'selectText'
      if (/\.AXValue\.Set$|^(?:Range)?Value\.SetValue$/u.test(action)) return 'setValue'
      break
    }
    case 'pressKey':
    case 'sendKeyEvent': {
      if (isInputRelease(op)) break
      const key = op.params.key.toLowerCase().replace(/^key/u, '')
      const mods = op.method === 'pressKey' ? op.params.modifiers?.map((m) => m.toLowerCase()) : undefined
      // A split key-down may complete a chord. Never apply this to the original release.
      const chord =
        op.method === 'sendKeyEvent' || mods?.some((m) => ['meta', 'command', 'ctrl', 'control'].includes(m))
      if ((chord && key === 'w') || (key === 'f4' && (op.method === 'sendKeyEvent' || mods?.includes('alt'))))
        return 'closeWindow'
      if (chord && key === 'v') return 'paste'
      if (
        (chord && key === 'n' && denied.includes('create')) ||
        (chord && key === 's' && denied.includes('setValue')) ||
        (['delete', 'backspace'].includes(key) && denied.includes('delete')) ||
        (['return', 'enter'].includes(key) && denied.includes('outward'))
      )
        return
      break
    }
  }
  return op.method
}

export function semanticClick(op: CuaOperation) {
  return (
    op.method === 'click' &&
    'elementId' in op.params &&
    (op.params.mouseButton ?? 'left') === 'left' &&
    (op.params.clickCount ?? 1) === 1 &&
    op.params.holdMs === undefined &&
    !op.params.modifiers?.length
  )
}

export function menuPasteSupported(
  op: CuaOperation | undefined,
  platform: string,
  has: (feature: 'menus' | 'menuPaste') => boolean,
) {
  return (
    (!op || (op.method === 'paste' && op.params.format !== 'html')) &&
    platform === 'darwin' &&
    has('menus') &&
    has('menuPaste')
  )
}

function hoverAvailable(
  platform: string,
  features: readonly string[],
  limits: Pick<InteractionConstraints, 'allowSemanticHover'>,
) {
  return platform === 'darwin' && limits.allowSemanticHover !== false && features.includes('semanticHover')
}

export function interactionPlan(
  op: CuaOperation,
  platform: string,
  features: readonly string[],
  limits: InteractionConstraints = {},
) {
  const denied = limits.deniedEffects ?? []
  const effect = effectOf(op, denied)
  if (!effect || denied.includes(op.method) || denied.includes(effect)) return
  const semanticHover =
    op.method === 'mouseMove' &&
    'elementId' in op.params &&
    !op.params.useSystemInput &&
    hoverAvailable(platform, features, limits)
  const reopen =
    effect === 'show' &&
    !('windowId' in op.params) &&
    limits.allowReopen === true &&
    !denied.includes('create')
  const way: Way =
    'useSystemInput' in op.params && op.params.useSystemInput === true
      ? 'system_input'
      : defaultWay(
          effect,
          platform,
          features,
          semanticHover ||
            (limits.maxWay === 'background' && features.includes('semanticClick') && semanticClick(op)),
          menuPasteSupported(op, platform, (name) => features.includes(name)),
        )
  return { way, effect, reopen, semanticHover }
}

function defaultWay(
  effect: CuaMethod,
  platform: string,
  features: readonly string[],
  semanticPointer: boolean,
  menuPaste: boolean,
): Way {
  if (effect === 'show') return 'restore'
  if (['moveWindow', 'resizeWindow', 'minimizeWindow', 'restoreWindow', 'closeWindow'].includes(effect))
    return platform === 'darwin' ? 'focus' : 'restore'
  if (
    effect === 'activate' ||
    (effect === 'paste' && !menuPaste) ||
    effect === 'toggleMouse' ||
    effect === 'drag' ||
    (platform === 'win32' && (effect === 'getApp' || effect === 'launchApp')) ||
    (['pressKey', 'sendKeyEvent'].includes(effect) && !features.includes('backgroundKeyboard')) ||
    (['click', 'mouseMove', 'scroll'].includes(effect) &&
      !semanticPointer &&
      !features.includes('backgroundPointer'))
  )
    return 'focus'
  return 'background'
}

// Only reject methods for which no variant fits the interaction ceiling.
export function withinScope(
  method: CuaMethod,
  platform: string,
  features: readonly string[],
  limits: Pick<InteractionConstraints, 'allowSemanticHover'> & { maxWay: Way },
) {
  if (limits.maxWay === 'system_input' || limits.maxWay === 'focus') return true
  const semantic =
    (method === 'mouseMove' && hoverAvailable(platform, features, limits)) ||
    (method === 'click' && features.includes('semanticClick'))
  const menu =
    method === 'paste' && menuPasteSupported(undefined, platform, (feature) => features.includes(feature))
  const way = defaultWay(method, platform, features, semantic, menu)
  return way === 'background' || (way === 'restore' && limits.maxWay === 'restore')
}
