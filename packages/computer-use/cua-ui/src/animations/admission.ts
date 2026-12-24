import type { Backend, VisualCue } from '@agnes/cua-contract'
import { type Viewport, validRect } from './transform.js'

type Binding = Pick<
  VisualCue,
  'owner' | 'leaseId' | 'actionId' | 'target' | 'controlEpoch' | 'geometryRevision'
>
type Proof = 'located' | 'delivered' | 'executed_drag' | 'verified_bounds'

/** Supplied by the trusted lease/receipt owner, never decoded from the cue. */
export type Admission = Binding & {
  expiresAt: number
  enabled: boolean
  reducedMotion: boolean
  proof: Proof
  viewport: Viewport
  surface:
    | { kind: 'evidence'; redacted: true }
    | {
        kind: 'native'
        backend: Backend
        visible: boolean
        currentSpace: boolean
        unobscured: boolean
        focusVerified: boolean
        clickThrough: boolean
        nonActivating: boolean
        captureExcluded: boolean
        privacyClear: boolean
      }
}

/** Execution owns the receipt, recipient and revocation decisions for each candidate frame. */
export interface AdmissionRules {
  /** Return live, independently verified state for this cue, or undefined to withhold it. */
  current(candidate: VisualCue): Admission | undefined
  /** Invalidated synchronously on takeover, revocation, loss of focus, or surface changes. */
  subscribe(invalidate: () => void): () => void
}

const proofs = { pointer: 'located', click: 'delivered', border: 'verified_bounds', drag: 'executed_drag' }
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0

/** Keep incidental fields such as a purported receipt out of the execution callback. */
export function snapshotCue(candidate: VisualCue): VisualCue | undefined {
  const { owner, leaseId, actionId, target, controlEpoch, geometryRevision, seq, kind, bounds, ttlMs } =
    candidate
  if (
    ![owner, leaseId, actionId, target].every(
      (s) => typeof s === 'string' && s.length > 0 && s.length <= 512,
    ) ||
    !counter(seq) ||
    !counter(controlEpoch) ||
    !counter(geometryRevision) ||
    typeof kind !== 'string' ||
    (kind !== 'clear' && !Object.hasOwn(proofs, kind)) ||
    !validRect(bounds, kind !== 'border') ||
    !Number.isFinite(ttlMs) ||
    (kind === 'clear' ? ttlMs < 0 : ttlMs <= 0)
  )
    return
  return Object.freeze({
    owner,
    leaseId,
    actionId,
    target,
    controlEpoch,
    geometryRevision,
    seq,
    kind,
    bounds: Object.freeze([...bounds] as const),
    ttlMs,
  })
}

export function sameBinding(a: Binding, b: Binding) {
  return (
    a.owner === b.owner &&
    a.leaseId === b.leaseId &&
    a.actionId === b.actionId &&
    a.target === b.target &&
    a.controlEpoch === b.controlEpoch &&
    a.geometryRevision === b.geometryRevision
  )
}

function admitted(a: Admission, c: VisualCue, time: number) {
  const s = a.surface
  if (
    !sameBinding(a, c) ||
    a.enabled !== true ||
    typeof a.reducedMotion !== 'boolean' ||
    !Number.isFinite(time) ||
    !Number.isFinite(a.expiresAt) ||
    !(time < a.expiresAt) ||
    c.kind === 'clear' ||
    proofs[c.kind] !== a.proof
  )
    return false
  if (s.kind === 'evidence') return s.redacted === true
  return (
    s.kind === 'native' &&
    ['macos', 'windows', 'x11'].includes(s.backend) &&
    s.visible === true &&
    s.currentSpace === true &&
    s.unobscured === true &&
    s.focusVerified === true &&
    s.clickThrough === true &&
    s.nonActivating === true &&
    s.captureExcluded === true &&
    s.privacyClear === true
  )
}

/** Recheck live execution state before drawing. Only presentation data leaves this boundary. */
export function checkAdmission(rules: AdmissionRules, cue: VisualCue, now: () => number) {
  const state = rules.current(cue)
  const time = now()
  if (!state || !admitted(state, cue, time)) return { disabled: state?.enabled !== true }
  const { viewport, surface, reducedMotion, expiresAt } = state
  return {
    display: {
      time,
      expiresAt,
      viewport,
      reducedMotion,
      mac: surface.kind === 'native' && surface.backend === 'macos',
      fingerprint: JSON.stringify([viewport, surface, reducedMotion]),
    },
  }
}
