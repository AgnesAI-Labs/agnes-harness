import type { CuaWindowInfo } from '@agnes/cua/protocol'
import type { MacAction } from './mac-session.js'

type Node = {
  elementId: string
  role: string
  label: string
  enabled: boolean
  hasValue?: boolean
  editable?: boolean
  focused?: boolean
}
export async function inspect(act: MacAction, appHandle: string, windowId: string) {
  const state = await act({ method: 'getState', params: { appHandle, windowId, details: true } })
  const elements: Node[] = state.tree
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  if (
    elements.some(
      (el) =>
        !el ||
        typeof el.elementId !== 'string' ||
        !el.elementId ||
        typeof el.role !== 'string' ||
        typeof el.label !== 'string' ||
        typeof el.enabled !== 'boolean',
    ) ||
    new Set(elements.map((el) => el.elementId)).size !== elements.length
  )
    throw Error('INVALID_RESULT')
  return { ...state, windowId, elements, until: performance.now() + 7000 }
}

type Snapshot = Awaited<ReturnType<typeof inspect>>

function edit(act: MacAction, tree: Snapshot, command: string) {
  const match = /^(fill|type|end|select|press) ([1-9]\d*)(?: (.+))?$/u.exec(command)
  if (!match || performance.now() >= tree.until) return
  const [, verb, index, text] = match
  const item = tree.elements[Number(index) - 1]
  if (!item?.enabled) return
  const { appHandle, windowId, snapshotId } = tree
  const ref = { appHandle, windowId, snapshotId, elementId: item.elementId }
  if (item.role === 'AXCheckBox')
    return verb === 'press' && !text ? act({ method: 'invoke', params: ref }) : undefined
  if (item.role !== 'AXTextArea' || !text || Buffer.byteLength(text) > 512 || /[\p{Cc}\p{Cf}]/u.test(text))
    return
  if ((verb === 'select' || verb === 'end') && item.hasValue)
    return act({
      method: 'selectText',
      params: { ...ref, text, selectionType: verb === 'end' ? 'cursor_after' : 'text' },
    })
  if (verb === 'fill' && item.hasValue === false && item.editable === true)
    return act({ method: 'setValue', params: { ...ref, value: text } })
  if (verb === 'type' && item.focused === true)
    return act({ method: 'typeText', params: { appHandle, windowId, text } })
}

// Exercise only the signed helper's own sample windows. Confirm every effect
// using the helper's readback and capture a fresh observation before each edit.
export async function demo(act: MacAction, appHandle: string) {
  const windows = await act({ method: 'listWindows', params: { appHandle } })
  const a = windows.find((w) => w.title === 'Sample A')
  const b = windows.find((w) => w.title === 'Sample B')
  if (windows.length !== 2 || !a || !b || a.windowId === b.windowId) throw new Error('DEMO_FAILED')
  const first = await inspect(act, appHandle, a.windowId)
  const editor = first.elements.findIndex((e) => e.role === 'AXTextArea')
  const fill = await edit(act, first, `fill ${editor + 1} AGH 本机测试`)
  const second = await inspect(act, appHandle, a.windowId)
  const box = second.elements.findIndex((e) => e.role === 'AXCheckBox')
  if (!fill?.dispatched || !second.elements.some((e) => e.role === 'AXTextArea' && e.hasValue))
    throw new Error('DEMO_FAILED')
  const press = await edit(act, second, `press ${box + 1}`)
  if (!press?.dispatched) throw new Error('DEMO_FAILED')
  const protectedTree = await inspect(act, appHandle, b.windowId)
  if (!protectedTree.elements.some((e) => e.role === 'AXTextArea' && e.hasValue))
    throw new Error('DEMO_FAILED')
  return {
    windows: windows.length,
    text: 'confirmed',
    checkbox: 'confirmed',
    protectedDraft: true,
  }
}

const help = [
  'windows 列出窗口 · use N 选择窗口 · inspect 刷新控件 · stop 退出',
  'fill N 文本 填入空白编辑框 · end N 文本 移到指定文本之后 · type N 文本 在光标处插入',
  'select N 文本 选中指定文本 · press N 切换复选框。每次操作都要在 Mac 上单独确认。',
  '请勿输入敏感信息。窗口标题和标签由应用提供。',
].join('\n')
function label(value: string) {
  return JSON.stringify(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 100))
}

export async function consoleSession(
  act: MacAction,
  appHandle: string,
  ask: () => Promise<string>,
  print: (value: string) => void,
) {
  let windows: readonly CuaWindowInfo[] = []
  let target: string | undefined
  let tree: Snapshot | undefined
  async function list() {
    tree = undefined
    target = undefined
    windows = await act({ method: 'listWindows', params: { appHandle } })
    for (const [i, w] of windows.entries()) print(`${i + 1} ${label(w.title)}`)
    if (!windows.length) print('未找到窗口，请在配对应用中打开窗口后输入 windows。')
  }
  async function refresh() {
    if (!target) return
    tree = await inspect(act, appHandle, target)
    tree.elements = tree.elements.filter((e) => e.enabled && ['AXTextArea', 'AXCheckBox'].includes(e.role))
    for (const [i, e] of tree.elements.entries())
      print(`${i + 1} ${e.role} ${label(e.label)}${e.hasValue ? '（已有文字）' : ''}`)
    if (!tree.elements.length) print('未找到支持的可编辑控件。')
    if (tree.truncated || tree.hasUnreadableElements) print('仅显示部分控件。')
  }
  print(help)
  await list()
  while (true) {
    const line = await ask()
    if (line === 'stop' || line === 'exit') return
    if (line === 'windows') {
      await list()
      continue
    }
    if (/^use [1-9]\d*$/.test(line)) {
      target = windows[Number(line.slice(4)) - 1]?.windowId
      tree = undefined
      if (target) await refresh()
      else print('窗口编号无效。')
      continue
    }
    if (line === 'inspect' && target) {
      await refresh()
      continue
    }
    if (line === 'help' || !tree) {
      print(help)
      continue
    }
    const action = edit(act, tree, line)
    if (!action) {
      print('请检查指令、控件编号或内容，操作超时请用 inspect 刷新。')
      continue
    }
    tree = undefined
    const result = await action
    print(result.dispatched ? '已确认操作结果。' : '目标已符合要求。')
    await refresh()
  }
}
