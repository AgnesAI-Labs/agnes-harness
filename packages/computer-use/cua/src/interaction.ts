import type { Way } from '@agnes/cua-contract'
import type { CuaMethod, CuaOperation } from './protocol.js'

export const interactionLevel = { background: 'L4', restore: 'L3', focus: 'L2', system_input: 'L1' } as const

// Direct text can narrow the task or identify a candidate for review. Neither
// a match nor the absence of an exclusion supplies a grant. Ignore quoted payloads.
export function interactionLimits(instruction: string) {
  const task = instruction.replace(/「[^「」]*」|“[^“”]*”|"[^"]*"/gu, '')
  const quiet =
    /(?:仅|只(?:能|允许)?)?(?:在)?后台(?:操作|执行|完成)|仅后台|不打扰|不要打扰|background.only|do not disturb/iu.test(
      task,
    )
  const exclusions = task
    .split(/[，。！？,;；\n]/u)
    .filter((s) =>
      /不要|不许|禁止|不允|不可|不准|不得|请勿|别|避免|不(?!打扰)|\b(?:without|no|never|not)\b|n['’]t/iu.test(
        s,
      ),
    )
  const denied = (name: RegExp) => exclusions.some((s) => name.test(s))
  const deniedEffects: string[] = []
  if (denied(/激活|前台|聚焦|焦点|activate|focus/iu)) deniedEffects.push('activate')
  if (denied(/恢复|还原|restore/iu)) deniedEffects.push('restoreWindow')
  const layout = denied(/窗口布局|window layout/iu)
  if (layout || denied(/移动窗口|窗口位置|\bmove (?:the )?window\b/iu)) deniedEffects.push('moveWindow')
  if (layout || denied(/缩放窗口|最大化|窗口(?:大小|尺寸)|\b(?:resize|zoom|maximi[sz]e)\b/iu))
    deniedEffects.push('resizeWindow')
  if (layout || denied(/最小化|\bminimi[sz]e\b/iu)) deniedEffects.push('minimizeWindow')
  if (denied(/关闭|关掉|退出|close|quit/iu)) deniedEffects.push('closeWindow')
  if (denied(/删除|删掉|清空|delete|erase/iu)) deniedEffects.push('delete')
  if (denied(/覆盖|替换|overwrite|replace/iu)) deniedEffects.push('setValue')
  if (denied(/新建|创建|create|new document/iu)) deniedEffects.push('create')
  if (denied(/发送|外发|提交|send|submit/iu)) deniedEffects.push('outward')
  if (denied(/粘贴|剪贴板|paste|clipboard/iu)) deniedEffects.push('paste')
  const hover = /悬停|\bhover\b/iu
  if (denied(hover)) deniedEffects.push('mouseMove')
  const refuseReopen = deniedEffects.includes('create') || denied(/重新打开|重开|reopen/iu)
  return {
    maxWay: quiet ? ('background' as const) : ('focus' as const),
    allowActivation: !quiet && !deniedEffects.includes('activate'),
    allowWindowRestore: !quiet && !deniedEffects.includes('restoreWindow'),
    allowUnhide: !quiet && !denied(/取消隐藏|显示窗口|unhide/iu),
    allowReopen:
      !quiet &&
      !refuseReopen &&
      /(?:允许|请|可以)\s*(?:重新打开|重开)|\b(?:allow|please) reopen\b/iu.test(task),
    refuseReopen,
    allowClipboard: !quiet && !deniedEffects.includes('paste'),
    allowSemanticHover:
      hover.test(task) &&
      !deniedEffects.includes('mouseMove') &&
      !/轨迹|拖动|拖拽|按住|真实鼠标|系统指针|\b(?:drag|hold|trajectory|physical pointer)\b/iu.test(task),
    deniedEffects,
  }
}

export function isAXAdjustment(action: string) {
  return action === 'AXIncrement' || action === 'AXDecrement'
}

// Resolve known aliases before approval. An opaque gesture cannot prove it
// avoids a forbidden consequence. Never use a label as proof of a safe effect.
function effectOf(op: CuaOperation, denied: readonly string[]): CuaMethod {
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
    case 'pressKey': {
      const key = op.params.key.toLowerCase()
      const command = op.params.modifiers?.some((m) =>
        ['meta', 'command', 'ctrl', 'control'].includes(m.toLowerCase()),
      )
      if (command && (key === 'w' || key === 'keyw')) return 'closeWindow'
      break
    }
    case 'sendKeyEvent':
      if (op.params.direction === 'up') return op.method
      if (op.params.key.toLowerCase() === 'v') return 'paste'
      break
    case 'toggleMouse':
      if (op.params.direction === 'up') return op.method
      break
    case 'invoke':
    case 'click':
    case 'drag':
      break
    default:
      return op.method
  }
  if (denied.length) throw Error('BLOCKED')
  return op.method
}

export function menuPasteSupported(
  op: CuaOperation,
  platform: string,
  has: (feature: 'menus' | 'menuPaste') => boolean,
) {
  return (
    op.method === 'paste' &&
    platform === 'darwin' &&
    op.params.format !== 'html' &&
    has('menus') &&
    has('menuPaste')
  )
}

export function interactionPlan(
  op: CuaOperation,
  platform: string,
  features: readonly string[],
  limits: ReturnType<typeof interactionLimits>,
) {
  const effect = effectOf(op, limits.deniedEffects)
  // Known aliases can be refused before a live action lookup. The reviewer
  // still checks the independently verified effects and the one-shot decision.
  if (limits.deniedEffects.includes(op.method) || limits.deniedEffects.includes(effect))
    throw Error('BLOCKED')
  const semanticHover =
    op.method === 'mouseMove' &&
    !op.params.useSystemInput &&
    platform === 'darwin' &&
    limits.allowSemanticHover &&
    features.includes('semanticHover')
  const reopen = effect === 'show' && !('windowId' in op.params)
  if (reopen && limits.refuseReopen) throw Error('BLOCKED')
  let way: Way = 'background'
  if ('useSystemInput' in op.params && op.params.useSystemInput === true) way = 'system_input'
  else if (effect === 'show') way = 'restore'
  else if (['moveWindow', 'resizeWindow', 'minimizeWindow', 'restoreWindow', 'closeWindow'].includes(effect))
    way = platform === 'darwin' ? 'focus' : 'restore'
  else if (
    effect === 'activate' ||
    (effect === 'paste' && !menuPasteSupported(op, platform, (name) => features.includes(name))) ||
    effect === 'toggleMouse' ||
    effect === 'drag' ||
    (platform === 'win32' && (effect === 'getApp' || effect === 'launchApp')) ||
    (['pressKey', 'sendKeyEvent'].includes(effect) && !features.includes('backgroundKeyboard')) ||
    (['click', 'mouseMove', 'scroll'].includes(effect) &&
      !semanticHover &&
      !features.includes('backgroundPointer'))
  )
    way = 'focus'
  return { way, effect, reopen: reopen && limits.allowReopen, semanticHover }
}
