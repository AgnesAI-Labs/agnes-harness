import { parseJson, requireWire } from './framing.js'
import type { Failure, Method, WireFrame } from './index.js'
import { nativeProtocol } from './manifest.js'
import {
  array,
  bool,
  either,
  type Fields,
  int,
  numeric,
  object,
  one,
  positive,
  type Rule,
  ref,
  shape,
  uint,
} from './rules.js'

export { MAX_FRAME, packet, parseJson, records, requireWire } from './framing.js'

const hex: Rule = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
const mode = one('app', 'step')
const cleanup = one('clear', 'unknown', 'failed')
const stop = shape({ epoch: uint, inFlight: array(ref), cleanup })
const failure = one(
  ...([
    'DENIED',
    'BLOCKED',
    'CANCELLED',
    'STALE_TARGET',
    'CONTROL_LOST',
    'STALE_REVIEW',
    'USER_BUSY',
    'RESOURCE_BUSY',
    'CAPTURE_LIMIT',
    'CAPTURE_ENUMERATION_FAILED',
    'CAPTURE_FAILED',
    'ENCODE_FAILED',
    'DESKTOP_QUEUE_TIMEOUT',
    'UNSUPPORTED',
    'PERMISSION_REQUIRED',
    'UNKNOWN_OUTCOME',
    'PARTIAL',
    'READBACK_FAILED',
    'VERIFY_REQUIRED',
    'CLEANUP_FAILED',
    'NOT_RUNNING',
    'AMBIGUOUS',
    'WINDOW_NOT_EXPOSED',
    'WINDOW_UNAVAILABLE',
    'WINDOW_CHANGED',
    'STALE_SNAPSHOT',
    'BACKGROUND_RESTORE_UNAVAILABLE',
    'UNVERIFIED',
    'LOGIN_REQUIRED',
    'SENSITIVE',
    'UNAVAILABLE',
    'INVALID_REQUEST',
    'TIMEOUT',
  ] satisfies Failure[]),
)
const lease = shape({ id: ref, connection: ref, epoch: uint, ttlMs: int(1, 15000) })
const state = one('not_required', 'unknown', 'not_granted', 'restricted', 'restart_required', 'granted')
const macKind = one('accessibility', 'screen_capture', 'input_monitoring')
const snapshot = {
  kind: macKind,
  state,
  helperBuild: ref,
  processEpoch: uint,
  revision: uint,
  checkedAt: ref,
}
const permission = either(
  shape({ ...snapshot, platform: one('darwin') }),
  shape({ platform: one('win32'), kind: one('integrity', 'interactive_desktop'), state, revision: uint }),
  shape(
    {
      platform: one('linux'),
      kind: one('atspi', 'display', 'portal_source', 'portal_control'),
      state,
      revision: uint,
    },
    { sourceEpoch: uint },
  ),
)
const interrupt = shape({ leaseId: ref, epoch: uint }, { actionId: ref })
const empty = shape({})
const hello = either(
  shape({
    role: one('execution', 'management'),
    min: one(nativeProtocol),
    max: one(nativeProtocol),
    helperBuild: ref,
    contractSha256: hex,
    manifestDigest: hex,
    challenge: hex,
  }),
  shape({ proof: hex }),
)
const turn: Rule = (x) => ref(x) && typeof x === 'string' && !/[\s/\\]/u.test(x)
// Wire v2 allowlist. Catalog queries, capabilities and handoff stay in the runtime.
// The native client checks the complete parameter and result schemas.
export const wireMethods = [
  'getApp',
  'launchApp',
  'activate',
  'show',
  'listWindows',
  'getState',
  'screenshot',
  'listActions',
  'getActionSchema',
  'performAction',
  'invoke',
  'setValue',
  'selectText',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
  'toggleMouse',
  'mouseMove',
  'click',
  'scroll',
  'drag',
  'wait',
  'moveWindow',
  'resizeWindow',
  'minimizeWindow',
  'restoreWindow',
  'closeWindow',
] as const
const operation = shape({ method: one(...wireMethods), params: object })
const signedRequest: Rule = (value) => typeof value === 'string' && operation(parseJson(Buffer.from(value)))

const requests: Record<Method, Rule> = {
  hello,
  open: shape({
    actor: ref,
    profile: ref,
    generation: ref,
    device: ref,
    desktop: ref,
    rootId: ref,
    session: ref,
    lane: ref,
    toolUseId: ref,
    cancelEpoch: uint,
    definitionFingerprint: ref,
    permissionMode: mode,
  }),
  operate: shape(
    {
      toolUseId: ref,
      request: signedRequest,
      grantRevision: positive,
      cancelEpoch: uint,
      operationId: ref,
      permit: ref,
    },
    {
      destination: one('history', 'sample'),
      stateBytes: int(1, 1_048_576),
      allowReopen: bool,
      semanticHover: one(true),
      menuPaste: one(true),
      actionRef: hex,
      schemaRevision: ref,
    },
  ),
  cancel: interrupt,
  revoke: interrupt,
  close: empty,
  ping: empty,
  'turn.begin': shape({ turn, animation: bool }),
  'turn.end': shape({ turn }),
  'feedback.preference': shape({ turn, animation: bool }),
  'feedback.keepAlive': shape({ turn }),
  'guide.present': shape({ kind: macKind, gesture: ref }),
  'guide.dismiss': shape({ guideId: ref }),
  'permission.probe': shape({ kind: macKind }),
}
const replies: Record<Method, Rule> = {
  hello: either(shape({ challenge: hex, proof: hex }), shape({ proof: hex })),
  open: lease,
  operate: either(
    shape({ result: (value) => object(value) || Array.isArray(value) }),
    // AXErrorSuccess or AXZoomWindow's independently verified resize.
    // The execution client verifies the original action and platform.
    shape({
      result: shape({ dispatched: one(true) }, { foregroundChanged: one(true, false, null) }),
      axCode: one(0, -25205),
    }),
  ),
  cancel: () => false,
  revoke: () => false,
  close: stop,
  ping: empty,
  'turn.begin': empty,
  'turn.end': empty,
  'feedback.preference': empty,
  'feedback.keepAlive': empty,
  'permission.probe': shape(snapshot),
  'guide.present': shape({ guideId: ref }),
  'guide.dismiss': empty,
}
export type Role = 'execution' | 'management'
const management = one('guide.present', 'guide.dismiss', 'permission.probe')
const control = one('cancel', 'revoke')
const correlation = { seq: positive, requestId: ref }
const visualGesture = either(
  shape({ kind: one('move') }),
  shape({ kind: one('click'), count: int(1, 2), holdMs: int(0, 600_000) }),
  shape({ kind: one('drag'), toX: numeric, toY: numeric, durationMs: int(0, 600_000) }),
)
const visual = either(
  shape({ kind: one('light'), owner: ref, window: ref }),
  shape({
    kind: one('point'),
    owner: ref,
    window: ref,
    sequence: positive,
    x: numeric,
    y: numeric,
    gesture: visualGesture,
  }),
  shape({ kind: one('clear'), owner: ref }),
  shape({ kind: one('clearAll') }),
)
const eventRules: Fields = {
  visual,
  cue: shape({
    owner: ref,
    leaseId: ref,
    actionId: ref,
    target: ref,
    geometryRevision: uint,
    controlEpoch: uint,
    seq: uint,
    kind: one('pointer', 'border', 'click', 'drag', 'clear'),
    bounds: (x) => Array.isArray(x) && x.length === 4 && x.every(int(-2147483648, 2147483647)),
    ttlMs: int(1, 30000),
  }),
  activity: shape({ leaseId: ref, active: bool }),
  permission,
}

// The method of a reply is derived from the pending request, never trusted from the peer.
export function assertWireFrame(
  x: unknown,
  method: Method,
  role: Role = 'execution',
): asserts x is WireFrame {
  requireWire(
    Object.hasOwn(requests, method) &&
      (role === 'execution' || role === 'management') &&
      (method === 'hello' || method === 'ping' || management(method) === (role === 'management')),
  )
  requireWire(object(x))
  if (x.kind === 'request') {
    const scoped = !management(method) && !one('hello', 'open', 'ping')(method)
    const header = shape(
      {
        v: one(nativeProtocol),
        connection: ref,
        ...correlation,
        method: one(method),
        timeoutMs: int(1, 30000),
        ...(scoped ? { leaseId: ref } : {}),
      },
      control(method) ? { actionId: ref } : {},
    )
    requireWire(
      shape({ kind: one('request'), header, payload: requests[method] })(x) &&
        object(x.payload) &&
        object(x.header),
    )
    if (method === 'hello')
      requireWire(
        x.header.seq === 1
          ? x.payload.role === role
          : x.header.seq === 2 && Object.hasOwn(x.payload, 'proof'),
      )
    if (
      method === 'operate' &&
      (x.payload.stateBytes !== undefined ||
        x.payload.allowReopen !== undefined ||
        x.payload.semanticHover !== undefined ||
        x.payload.menuPaste !== undefined ||
        x.payload.actionRef !== undefined ||
        x.payload.schemaRevision !== undefined)
    ) {
      requireWire(x.payload.destination === undefined && typeof x.payload.request === 'string')
      const request = parseJson(Buffer.from(x.payload.request))
      requireWire(object(request))
      if (x.payload.stateBytes !== undefined) requireWire(request.method === 'getState')
      if (x.payload.menuPaste !== undefined)
        requireWire(
          request.method === 'paste' &&
            object(request.params) &&
            (request.params.format === undefined || request.params.format === 'text'),
        )
      if (x.payload.semanticHover !== undefined)
        requireWire(
          request.method === 'mouseMove' && object(request.params) && request.params.useSystemInput !== true,
        )
      if (x.payload.actionRef !== undefined || x.payload.schemaRevision !== undefined)
        requireWire(
          request.method === 'performAction' &&
            x.payload.actionRef !== undefined &&
            x.payload.schemaRevision !== undefined,
        )
      if (x.payload.allowReopen !== undefined)
        requireWire(
          x.payload.allowReopen === true &&
            request.method === 'show' &&
            object(request.params) &&
            !Object.hasOwn(request.params, 'windowId'),
        )
    }
    if (control(method))
      requireWire(x.payload.leaseId === x.header.leaseId && x.payload.actionId === x.header.actionId)
  } else if (x.kind === 'event') {
    requireWire(
      role === 'execution' &&
        method !== 'hello' &&
        typeof x.topic === 'string' &&
        Object.hasOwn(eventRules, x.topic),
    )
    requireWire(
      shape({
        kind: one('event'),
        streamSeq: positive,
        epoch: uint,
        topic: ref,
        payload: eventRules[x.topic] ?? (() => false),
      })(x),
    )
  } else if (x.kind === 'cancelAck') {
    requireWire(control(method) && shape({ kind: one('cancelAck'), ...correlation, result: stop })(x))
  } else if (x.ok === true) {
    requireWire(shape({ kind: one('response'), ...correlation, ok: one(true), payload: replies[method] })(x))
  } else {
    // The authenticated client also checks the original signed operation.
    const failed = { kind: one('response'), ...correlation, ok: one(false), retryableRead: one(false) }
    const operation = { ...failed, phase: one('operate') }
    requireWire(
      method !== 'hello' &&
        (shape({ ...failed, code: failure, phase: ref })(x) ||
          (method === 'operate' &&
            either(
              shape({ ...operation, code: one('UNSUPPORTED'), detail: one('HOVER_UNAVAILABLE') }),
              shape({ ...operation, code: one('STALE_TARGET'), detail: one('SHOW_PREFLIGHT_STALE') }),
              shape({
                ...operation,
                code: one('UNKNOWN_OUTCOME', 'READBACK_FAILED', 'CLEANUP_FAILED'),
                axCode: either(one(0), int(-25214, -25200)),
              }),
              shape({
                ...operation,
                code: one('AMBIGUOUS'),
                detail: one('TEXT_NOT_FOUND', 'AMBIGUOUS_TEXT'),
              }),
            )(x))),
    )
  }
}
