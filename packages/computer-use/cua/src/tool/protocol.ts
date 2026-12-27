// Wire v2. Regenerate and verify both native validators when revising this contract.
import { type TProperties, type TSchema, Type } from '@sinclair/typebox'
import type { CuaAppHandle, CuaSnapshotId } from './types.js'

const strict = <P extends TProperties>(properties: P) =>
  Type.Object(properties, { additionalProperties: false })
const optional = Type.Optional
const nullable = <S extends TSchema>(schema: S) => Type.Union([schema, Type.Null()])
const integer = (minimum: number, maximum = Number.MAX_SAFE_INTEGER) => Type.Integer({ minimum, maximum })
const nonempty = Type.String({ minLength: 1 })
const windowId = nonempty
const pixelDimension = integer(1, 2 ** 32 - 1)
const point = Type.Number({ minimum: 0 })
const relativePoint = integer(0, 999)
const stateLimits = strict({ maxElements: integer(1, 100000), maxDepth: integer(1, 512) })
export const WindowsStateLimits = strict({ maxElements: integer(1, 10000), maxDepth: integer(1, 100) })
const app = { appHandle: nonempty }
const window = { ...app, windowId }
const surface = { ...app, windowId: optional(windowId) }
const mouseButton = Type.Union([Type.Literal('left'), Type.Literal('right'), Type.Literal('middle')])
const direction = Type.Union([Type.Literal('down'), Type.Literal('up')])
const pointer = {
  mouseButton: optional(mouseButton),
  modifiers: optional(
    Type.Array(
      Type.Union([
        Type.Literal('command'),
        Type.Literal('control'),
        Type.Literal('ctrl'),
        Type.Literal('option'),
        Type.Literal('alt'),
        Type.Literal('shift'),
        Type.Literal('win'),
        Type.Literal('fn'),
      ]),
    ),
  ),
}
const click = {
  ...pointer,
  clickCount: optional(Type.Union([Type.Literal(1), Type.Literal(2)])),
  holdMs: optional(
    Type.Integer({
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description: 'Milliseconds between each mouse press and release; omitted for an ordinary click.',
    }),
  ),
}
// JSON property names can include line breaks.
const jsonKey = Type.String({ pattern: '^[\\s\\S]*$' })
const jsonValue = (id: string) =>
  Type.Recursive(
    (self) =>
      Type.Union([
        Type.Null(),
        Type.Boolean(),
        Type.Number(),
        Type.String(),
        Type.Array(self),
        Type.Record(jsonKey, self),
      ]),
    { $id: id },
  )

export const elementId = Type.String({
  minLength: 1,
  description:
    'Opaque string defined by the platform provider, valid for at least the lifetime of one snapshot.',
})
const snapshot = { ...surface, snapshotId: nonempty, elementId }
const coordinate = { ...window, snapshotId: optional(nonempty) }
const absoluteCoordinate = {
  ...coordinate,
  x: point,
  y: point,
  relative: optional(
    Type.Literal(false, {
      description: 'Omitted or false uses pixels in the latest screenshot returned by this tool.',
    }),
  ),
}
const relativeCoordinate = {
  ...coordinate,
  x: relativePoint,
  y: relativePoint,
  relative: Type.Literal(true, {
    description: 'Use integer thousandths of the window width and height, from 0 to 999.',
  }),
}
const bounds = strict({ x: Type.Number(), y: Type.Number(), width: point, height: point })
export const MouseMoveTargets = [
  strict(snapshot),
  strict(absoluteCoordinate),
  strict(relativeCoordinate),
] as const
const drag = (dimension: typeof point | typeof relativePoint) => ({
  ...coordinate,
  ...pointer,
  fromX: dimension,
  fromY: dimension,
  toX: dimension,
  toY: dimension,
})
const scroll = { deltaLinesX: integer(-10, 10), deltaLinesY: integer(-10, 10) }
const systemInputOption = {
  useSystemInput: optional(
    Type.Boolean({
      description:
        'True sends system keyboard or mouse input and presses any requested keyboard modifiers. Omitted or false uses the provider default.',
    }),
  ),
}
function operation<M extends string, P extends TSchema>(method: M, params: P) {
  return strict({ method: Type.Literal(method), params })
}

const waitTime = integer(1, 5000)
const baseline = { ...app, after: nonempty, timeoutMs: waitTime }
const waitSource = Type.Union([Type.Literal('tree'), Type.Literal('pixels')])
const waitParams = (pixels: boolean) =>
  Type.Union([
    strict({
      ...baseline,
      windowId,
      condition: optional(
        pixels
          ? Type.Union([...waitSource.anyOf, Type.Literal('state'), Type.Literal('focus')])
          : Type.Union([Type.Literal('tree'), Type.Literal('state'), Type.Literal('focus')]),
      ),
    }),
    strict({
      ...baseline,
      windowId,
      condition: Type.Literal('stable'),
      source: pixels ? waitSource : Type.Literal('tree'),
      quietMs: waitTime,
    }),
    strict({ ...baseline, condition: Type.Literal('windows') }),
  ])
const handoffReason = Type.Union([
  Type.Literal('login'),
  Type.Literal('verification'),
  Type.Literal('user_action'),
])
const windowPosition = integer(-65535, 65535)
const windowSize = integer(1, 65535)

function initialState(limits: typeof stateLimits) {
  return strict({
    ...surface,
    includeMenus: optional(Type.Boolean({ description: 'Expand menu contents beyond menu-bar entries.' })),
    details: optional(Type.Boolean({ description: 'Include identifiers, native bounds and action names.' })),
    showDiff: optional(Type.Boolean({ description: 'Request changes since the previous comparable tree.' })),
    maxElements: optional(limits.properties.maxElements),
    maxDepth: optional(limits.properties.maxDepth),
  })
}

const continuation = strict({ ...surface, cursor: nonempty })
const initial = initialState(stateLimits)
const bounded = initialState(WindowsStateLimits)
export function stateRequest(expanded: boolean, pages: boolean) {
  const first = expanded ? initial : bounded
  return operation('getState', pages ? Type.Union([first, continuation]) : first)
}

function scrollRequest<I extends TProperties>(input: I) {
  return operation(
    'scroll',
    Type.Union([
      strict({ ...absoluteCoordinate, ...scroll, ...input }),
      strict({ ...relativeCoordinate, ...scroll, ...input }),
    ]),
  )
}
export const SystemOnlyScroll = scrollRequest({ useSystemInput: Type.Literal(true) })

const paste = { ...surface, text: Type.String() }
export const PlainPaste = operation('paste', strict({ ...paste, format: optional(Type.Literal('text')) }))

function requestSchema<I extends TProperties>(input: I) {
  return Type.Union([
    operation('getCapabilities', strict({})),
    operation('listApps', strict({})),
    operation('findApps', strict({ query: nullable(Type.String()) })),
    operation('getApp', strict({ selector: nonempty })),
    operation('launchApp', strict(app)),
    operation('activate', strict(app)),
    operation('show', strict(surface)),
    operation('listWindows', strict(app)),
    operation('getState', Type.Union([initial, continuation])),
    operation('listActions', strict(snapshot)),
    operation('getActionSchema', strict({ action: nonempty })),
    operation(
      'performAction',
      strict({ ...snapshot, action: nonempty, argument: optional(jsonValue('CuaArgument')) }),
    ),
    operation('invoke', strict(snapshot)),
    operation('toggleMouse', strict({ ...window, mouseButton, direction, ...input })),
    operation(
      'mouseMove',
      Type.Union(MouseMoveTargets.map((target) => strict({ ...target.properties, ...input }))),
    ),
    operation(
      'click',
      Type.Union(MouseMoveTargets.map((target) => strict({ ...target.properties, ...click, ...input }))),
    ),
    operation('setValue', strict({ ...snapshot, value: jsonValue('CuaValue') })),
    operation(
      'selectText',
      strict({
        ...snapshot,
        text: nonempty,
        prefix: optional(Type.String()),
        suffix: optional(Type.String()),
        selectionType: optional(
          Type.Union([Type.Literal('text'), Type.Literal('cursor_before'), Type.Literal('cursor_after')]),
        ),
      }),
    ),
    operation('typeText', strict({ ...surface, text: Type.String() })),
    operation(
      'paste',
      strict({
        ...paste,
        format: optional(Type.Union([Type.Literal('text'), Type.Literal('html')])),
      }),
    ),
    operation(
      'pressKey',
      strict({ ...surface, ...input, key: nonempty, modifiers: optional(Type.Array(Type.String())) }),
    ),
    operation('sendKeyEvent', strict({ ...surface, ...input, key: nonempty, direction })),
    scrollRequest(input),
    operation(
      'drag',
      Type.Union([
        strict({ ...drag(point), relative: optional(Type.Literal(false)), ...input }),
        strict({ ...drag(relativePoint), relative: relativeCoordinate.relative, ...input }),
      ]),
    ),
    operation('screenshot', strict(window)),
    operation('wait', waitParams(true)),
    operation('handoff', strict({ ...window, reason: handoffReason })),
    operation('moveWindow', strict({ ...window, x: windowPosition, y: windowPosition })),
    operation('resizeWindow', strict({ ...window, width: windowSize, height: windowSize })),
    operation('minimizeWindow', strict(window)),
    operation('restoreWindow', strict(window)),
    operation('closeWindow', strict(window)),
  ])
}

export const TextWait = operation('wait', waitParams(false))
export const Request = requestSchema({})
export const SystemInputRequest = requestSchema(systemInputOption)

export const NativeResourceParameters = {
  getState: stateLimits,
  drag: strict({ durationMs: integer(1, 5000), steps: integer(1, 240) }),
  paste: strict({
    maxClipboardBytes: integer(1024),
    pasteReadTimeoutMs: integer(1, 2 ** 31 - 1),
    maxElements: integer(1, 10000),
    maxDepth: integer(1, 100),
  }),
  findApps: strict({ maxAppMatches: integer(1, 1000) }),
}
const permission = Type.Union([Type.Literal('accessibility'), Type.Literal('screenRecording')])
export const NativeOnlyOperations = [
  operation('permissionStatus', strict({})),
  operation('applicationIcons', strict({ paths: Type.Array(nonempty) })),
  operation('requestPermission', strict({ permission })),
  operation('openPermissionSettings', strict({ permission })),
  operation('getHeldInputs', strict({})),
  operation('releaseHeldInputs', strict({})),
] as const

// Mark validated response IDs with distinct types while keeping the wire strings.
const appHandle = Type.Unsafe<CuaAppHandle>(nonempty)
export const AppResult = strict({
  appHandle,
  name: Type.String(),
  bundleId: optional(Type.String()),
  running: Type.Boolean(),
})
const processId = integer(1, 2 ** 31 - 1)
const identity = nullable(nonempty)
function applicationList<P extends TProperties>(fields: P) {
  // Select the running branch before removing fields that do not belong to it.
  return Type.Array(
    Type.Union([
      Type.Object({ ...fields, isRunning: Type.Literal(true), pid: optional(processId) }),
      Type.Object({ ...fields, isRunning: Type.Literal(false) }),
    ]),
  )
}
export const NativeAppsResult = applicationList({
  id: optional(nonempty),
  identity,
  name: Type.String(),
  bundleId: optional(Type.String()),
})
export const AppsResult = applicationList({
  id: nonempty,
  identity,
  displayName: Type.String(),
  bundleId: optional(nonempty),
  path: optional(nonempty),
})
export const WindowsResult = Type.Array(
  strict({
    windowId,
    appName: Type.String(),
    title: Type.String(),
    bounds,
    isOnScreen: Type.Boolean(),
    metadataOnly: optional(Type.Literal(true)),
    displayedOnSpace: optional(Type.Literal(true)),
    onCurrentSpace: nullable(Type.Boolean()),
  }),
)
export const StateResult = strict({
  appHandle,
  windowId: nullable(windowId),
  focusedWindowId: optional(nullable(windowId)),
  snapshotId: Type.Unsafe<CuaSnapshotId>(nonempty),
  tree: Type.String(),
  windows: WindowsResult,
  truncated: Type.Boolean(),
  nextCursor: optional(nonempty),
  hasUnreadableElements: optional(Type.Boolean()),
})

export const ActionNamesResult = Type.Array(Type.String())
export const ActionSchemaResult = strict({
  type: Type.Literal('object'),
  properties: strict({ argument: Type.Record(jsonKey, jsonValue('CuaSchemaValue')) }),
  required: Type.Union([Type.Tuple([]), Type.Tuple([Type.Literal('argument')])]),
  additionalProperties: Type.Literal(false),
})

// The last group must have zero pad bits. Keep the repeated group fixed-width.
const imageBase64 = Type.String({
  minLength: 1,
  pattern: '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$',
})
const positive = Type.Number({ exclusiveMinimum: 0 })
export const NativeScreenshotResult = strict({
  mimeType: Type.Literal('image/png'),
  data: imageBase64,
  pixelWidth: pixelDimension,
  pixelHeight: pixelDimension,
  windowId,
  bounds: strict({ ...bounds.properties, width: positive, height: positive }),
  coordinateSpace: Type.Union([Type.Literal('window-points'), Type.Literal('window-pixels')]),
})
export const ScreenshotResult = strict({
  ...NativeScreenshotResult.properties,
  mimeType: Type.Union([
    Type.Literal('image/png'),
    Type.Literal('image/jpeg'),
    Type.Literal('image/webp'),
    Type.Literal('image/gif'),
  ]),
  coordinateSpace: Type.Literal('screenshot-pixels'),
})
export const CapabilitiesResult = strict({
  platform: Type.String(),
  permissions: strict({ accessibility: Type.Boolean(), screenRecording: Type.Boolean() }),
  appLevelAccessibility: Type.Boolean(),
  systemInput: Type.Boolean({ default: false }),
  keyboard: Type.Array(Type.Union([Type.Literal('app'), Type.Literal('window')])),
  sessionLocked: nullable(Type.Boolean()),
  methods: Type.Array(Type.String()),
  coordinateSpace: Type.Literal('screenshot-pixels'),
  browser: Type.Literal(false),
})
export const ActionResult = strict({
  dispatched: Type.Boolean(),
  foregroundChanged: optional(nullable(Type.Boolean())),
})
const foregroundSample = strict({
  frontPid: nullable(Type.Number()),
  focusedWindowId: nullable(nonempty),
  frontWindowId: nullable(nonempty),
  frontWindowPid: nullable(Type.Number()),
})
export const ActivateResult = strict({
  dispatched: Type.Boolean(),
  foregroundChanged: optional(nullable(Type.Boolean())),
  windowId: optional(nullable(windowId)),
  foreground: optional(
    strict({
      requestId: nonempty,
      targetPid: Type.Number(),
      before: foregroundSample,
      after: foregroundSample,
      activationRequested: Type.Boolean(),
    }),
  ),
})
export const HoverResult = strict({
  ...ActionResult.properties,
  hoverRoute: Type.Union([
    Type.Literal('accessibility'),
    Type.Literal('system-pointer'),
    Type.Literal('window-message'),
  ]),
  systemPointerMoved: Type.Boolean(),
})
export const ShowResult = strict({
  ...ActionResult.properties,
  windowId: nullable(windowId),
  foregroundChanged: nullable(Type.Boolean()),
})
const waitEvidence = {
  observationId: optional(nonempty),
  snapshotId: optional(StateResult.properties.snapshotId),
  delta: optional(
    strict({
      added: integer(0, 200),
      removed: integer(0, 200),
      updated: Type.Array(elementId, { maxItems: 200 }),
      reordered: Type.Boolean(),
      partial: Type.Boolean(),
    }),
  ),
}
export const WaitResult = Type.Union([
  Type.Object({
    ...waitEvidence,
    matched: Type.Literal(true),
    timedOut: Type.Literal(false),
    changed: Type.Boolean(),
  }),
  Type.Object({
    ...waitEvidence,
    matched: Type.Literal(false),
    timedOut: Type.Literal(true),
    changed: Type.Literal(false),
  }),
])
export const HandoffResult = strict({
  handoffId: nonempty,
  state: Type.Literal('waiting_for_user'),
})

const windowAction = {
  ...ActionResult.properties,
  windowId,
  focusChanged: optional(nullable(Type.Boolean())),
  onCurrentSpace: nullable(Type.Boolean()),
}
const windowWithBounds = strict({ ...windowAction, bounds })
const windowWithoutBounds = strict(windowAction)
export const MoveWindowResult = windowWithBounds
export const ResizeWindowResult = windowWithBounds
export const MinimizeWindowResult = windowWithoutBounds
export const RestoreWindowResult = windowWithBounds
export const CloseWindowResult = windowWithoutBounds
export const ApplicationIcon = Type.String({
  maxLength: 65536,
  pattern: '^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$',
})
