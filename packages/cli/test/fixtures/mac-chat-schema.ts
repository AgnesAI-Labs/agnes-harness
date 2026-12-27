import { Ajv2020 } from 'ajv/dist/2020.js'

// Validate only the JSON disclosed to the text-only chat provider. No tool calls.
export function compileMacChat(tool: { description: string; parameters: object }) {
  const accepts = new Ajv2020({ strict: false }).compile(tool.parameters)
  const launch = { method: 'launchApp', params: { appHandle: 'a' } }
  const surface = { appHandle: 'a', windowId: 'w' }
  if (
    !tool.description.includes('getState') ||
    !accepts(launch) ||
    accepts({ ...launch, params: { ...launch.params, newInstance: true } }) ||
    !accepts({ method: 'getState', params: { ...surface, maxDepth: 3 } }) ||
    accepts({ method: 'getState', params: { ...surface, maxDepth: 0 } }) ||
    accepts({ method: 'screenshot', params: surface }) ||
    !accepts({ method: 'listApps', params: {} }) ||
    accepts({ method: 'listApps', params: { query: 'extra' } }) ||
    accepts({ request: { method: 'listApps', params: {} } })
  )
    throw new Error('wrong Mac tool view')
  return accepts
}

export const poem = '月光照在窗前\n风过一池星影\n山间起微雾 👩🏽‍🔬\n夜色轻如水 e\u0301'

// The tool returns its method's value directly. In particular, app and window
// lists are arrays. Only this fixture's own calls determine the next step.
export function macChatSample(calibration?: { method: 'setValue'; value: string }) {
  const methods: string[] = []
  let appHandle: string
  let windowId: string
  let firstSnapshot: string
  let written = false
  function next(content?: unknown) {
    if (!methods.length) return { method: 'findApps', params: { query: 'AGH Computer Use' } }
    const raw = typeof content === 'string' ? content.match(/>([[{].*[\]}])<\/untrusted/s)?.[1] : undefined
    if (!raw) throw Error('Missing sample result')
    const data = JSON.parse(raw)
    switch (methods.at(-1)) {
      case 'findApps': {
        if (
          !Array.isArray(data) ||
          data.length !== 1 ||
          !data[0]?.isRunning ||
          !data[0].id ||
          !Object.hasOwn(data[0], 'identity')
        )
          throw Error('Missing selected sample')
        if (calibration && (data[0].id !== 'selected' || data[0].identity !== 'ai.agnes.computer-use.debug'))
          throw Error('Unexpected sample identity')
        return { method: 'getApp', params: { selector: data[0].id } }
      }
      case 'getApp': {
        if (!data.running || !data.appHandle) throw Error('Sample is not running')
        if (calibration && data.bundleId !== 'ai.agnes.computer-use.debug') throw Error('Wrong bundle')
        appHandle = data.appHandle
        return { method: 'listWindows', params: { appHandle } }
      }
      case 'listWindows': {
        const matches = data.filter((row: { title: string }) => row.title === 'Sample A')
        if (matches.length !== 1 || !matches[0].windowId) throw Error('Ambiguous sample window')
        if (
          calibration &&
          (data.length !== 2 ||
            !data.some(
              (row: { title: string; windowId: string }) =>
                row.title === 'Sample B' && row.windowId && row.windowId !== matches[0].windowId,
            ))
        )
          throw Error('Unexpected sample windows')
        windowId = matches[0].windowId
        return { method: 'getState', params: { appHandle, windowId } }
      }
      case 'getState': {
        if (data.appHandle !== appHandle || data.windowId !== windowId || !data.snapshotId || data.truncated)
          throw Error('Wrong sample state')
        const fields = data.tree
          .split('\n')
          .map((line: string) => JSON.parse(line))
          .filter((node: { role: string }) => node.role === 'AXTextArea')
        if (fields.length !== 1 || !fields[0].elementId || fields[0].hasValue !== written)
          throw Error('Unexpected editor contents')
        if (written) {
          if (data.snapshotId === firstSnapshot) throw Error('Stale readback')
          return
        }
        if (!fields[0].editable) throw Error('Protected sample editor')
        firstSnapshot = data.snapshotId
        return {
          method: calibration?.method ?? 'setValue',
          params: {
            appHandle,
            windowId,
            snapshotId: firstSnapshot,
            elementId: fields[0].elementId,
            value: calibration?.value ?? poem,
          },
        }
      }
      case 'setValue': {
        if (data.dispatched !== true || written) throw Error('Unconfirmed sample write')
        written = true
        return { method: 'getState', params: { appHandle, windowId } }
      }
      default:
        throw Error('Unexpected sample method')
    }
  }
  return {
    methods,
    turn(content?: unknown) {
      const op = next(content)
      if (op) methods.push(op.method)
      return op
    },
  }
}
