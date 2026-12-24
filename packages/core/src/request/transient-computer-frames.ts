import type { EventInput } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ComputerFrame } from '@agnes/extension-api/action-review'
import type { RequestBody } from '@agnes/protocol'
import { decodeSafeImageBytes } from '@agnes/protocol-validation'
import { sessionIdentity } from '../loop/scope.js'
import { resolveModel } from '../step/inference.js'
import { resolvedModelRecord } from '../step/model-tools.js'
import type { SessionImpl } from '../step/session.js'
import { toolDeliveryPolicy } from './attachment-image-policy.js'

export type { ComputerFrame } from '@agnes/extension-api/action-review'

type Transport = (wire: RequestBody, frames: readonly { toolUseId: string; consume(): string }[]) => void
export function computerFrameRoute(s: SessionImpl) {
  const runtime = s.d.requestMedia
  const capture = runtime?.toolImages?.capture
  if (!runtime || !capture || !s.d.imageInputTokenFallback || capture.maxImagesPerModelRequest < 1) return
  const target = resolveModel(s, 'primary')
  const model = resolvedModelRecord(s.d.provider, target)
  if (
    !model?.input.includes('image') ||
    !model.input.includes('text') ||
    (model.inputLimits?.images?.maxPerRequest ?? 8) < 1 ||
    (model.inputLimits?.images?.maxPerMessage ?? 1) < 1
  )
    return
  let route: ReturnType<NonNullable<typeof s.d.provider.describeRoute>> | undefined
  try {
    route = s.d.provider.describeRoute?.(target.route, target.model)
  } catch {
    // An unavailable transport must leave the text/AX tool usable.
    return
  }
  if (!route || !('bindComputerFrames' in route) || typeof route.bindComputerFrames !== 'function') return
  const limits = toolDeliveryPolicy(model, runtime.mediaLimits, false, capture)
  const maxEdge = Math.min(1456, limits.maxWidth, limits.maxHeight)
  if (
    maxEdge < Math.max(8, limits.minDimension) ||
    limits.maxBytes < 45 ||
    runtime.mediaLimits.maxSelectedBlocks < 2
  )
    return
  return {
    key: JSON.stringify([
      s.key,
      s.lane,
      s.op()?.meta.turn,
      target,
      route.routeDigest,
      model.inputLimits,
      limits,
    ]),
    limits,
    maxEdge,
    bind: route.bindComputerFrames as Transport,
  }
}

export type FrameCandidate = {
  toolUseId: string
  seq: number
  bytes: number
  pixels: number
  selected: boolean
}
type Entry = {
  frame: string
  candidate: FrameCandidate
  bytes: Uint8Array
  current: () => boolean
  settle: ComputerFrame['settle']
  timer: ReturnType<typeof setTimeout>
  callSeq: number
  consumed: boolean
}

const instances = new WeakMap<object, TransientComputerFrames>()
export function computerFrames(s: SessionImpl) {
  let store = instances.get(sessionIdentity(s))
  if (!store) {
    store = new TransientComputerFrames()
    instances.set(sessionIdentity(s), store)
  }
  return store
}

// No pixels or read handles on TurnMemory, ledger rows, derived messages or provider traces.
class TransientComputerFrames {
  // Visual feedback survives frame consumption and inference, but never a
  // turn reset. A retired signal cannot be revived by a late tool completion.
  #feedback: { controller: AbortController; signal: AbortSignal } | undefined
  feedbackSignal(parent: AbortSignal) {
    if (!this.#feedback || this.#feedback.signal.aborted) {
      const controller = new AbortController()
      this.#feedback = { controller, signal: AbortSignal.any([parent, controller.signal]) }
    }
    return this.#feedback.signal
  }
  stopFeedback() {
    this.#feedback?.controller.abort()
    this.#feedback = undefined
  }
  readonly #pending = new Map<string, Entry>()
  readonly #delivered = new Map<string, Pick<Entry, 'current' | 'timer'>>()
  delivered(frame: string) {
    return this.#delivered.get(frame)?.current() === true
  }
  reset() {
    this.stopFeedback()
    this.clear()
    for (const { timer } of this.#delivered.values()) clearTimeout(timer)
    this.#delivered.clear()
  }
  stage(
    id: string,
    callSeq: number,
    frame: ComputerFrame,
    route: NonNullable<ReturnType<typeof computerFrameRoute>>,
    current: () => boolean,
  ) {
    const { limits, maxEdge } = route
    const { width, height, until, settle } = frame
    const remaining = until - performance.now()
    if (
      this.#pending.has(id) ||
      this.#delivered.has(frame.frame) ||
      !frame.frame ||
      !Number.isSafeInteger(frame.grantRevision) ||
      frame.grantRevision < 1 ||
      !(remaining > 0 && remaining <= 10000) ||
      width > maxEdge ||
      height > maxEdge ||
      !current()
    )
      throw Error('Invalid computer frame')
    const maxBytes = Math.min(limits.maxBytes, 4 * 1024 * 1024)
    // The decoder owns a new byte snapshot. dispatch.ts zeros the original on return.
    const image = decodeSafeImageBytes(
      { bytes: frame.bytes, mimeType: 'image/png' },
      {
        minDimensionPerImage: limits.minDimension,
        maxBytesPerImage: maxBytes,
        maxAggregateBytes: maxBytes,
        maxPixelsPerImage: limits.maxPixels,
        maxAggregatePixels: limits.maxPixels,
      },
    )
    if (image.width !== width || image.height !== height) {
      image.bytes.fill(0)
      throw Error('Invalid computer frame geometry')
    }
    const key = frame.frame
    const timer = setTimeout(
      () => {
        if (this.#pending.get(id)?.timer === timer) this.drop(id)
        if (this.#delivered.get(key)?.timer === timer) this.#delivered.delete(key)
      },
      Math.max(0, until - performance.now()),
    )
    timer.unref()
    this.#pending.set(id, {
      callSeq,
      frame: key,
      bytes: image.bytes,
      settle,
      timer,
      consumed: false,
      current: () => {
        try {
          return performance.now() < until && current()
        } catch {
          // A disconnected host cannot confirm the grant or window.
          return false
        }
      },
      candidate: { toolUseId: id, seq: 0, bytes: image.bytes.length, pixels: image.pixels, selected: false },
    })
  }
  committed(rows: readonly EventInput[], seqs: readonly number[]) {
    if (!this.#pending.size) return
    for (const [i, row] of rows.entries()) {
      if (row.type !== 'tool/result') continue
      const data = row.data as { toolUseId: string; isError: boolean }
      const entry = this.#pending.get(data.toolUseId)
      if (!entry) continue
      const seq = seqs[i]
      if (
        seq &&
        !entry.candidate.seq &&
        row.origin === 'tool:computer_use' &&
        data.isError === false &&
        row.sourceEventSeqs?.some((s) => s === entry.callSeq)
      )
        entry.candidate.seq = seq
      else this.drop(data.toolUseId)
    }
  }
  candidates(surface: readonly SurfaceNode[]) {
    const result: FrameCandidate[] = []
    for (const [id, entry] of this.#pending) {
      const c = entry.candidate
      if (
        entry.consumed ||
        !entry.current() ||
        !surface.some(
          (n) =>
            n.kind === 'tool_result' &&
            n.seq === c.seq &&
            !n.masked &&
            (n.event.data as { toolUseId: string }).toolUseId === id,
        )
      ) {
        this.drop(id)
        continue
      }
      c.selected = false
      result.push(c)
    }
    return result
  }
  selected() {
    for (const [id, entry] of this.#pending) if (!entry.candidate.selected || !entry.current()) this.drop(id)
    return Array.from(this.#pending.values(), (entry) => entry.candidate)
  }
  bind(s: SessionImpl, wire: RequestBody, selection: readonly FrameCandidate[]) {
    const route = computerFrameRoute(s)
    if (!route) throw Error('VISION_UNAVAILABLE')
    route.bind(
      wire,
      selection.map((c) => ({
        toolUseId: c.toolUseId,
        consume: () => {
          const entry = this.#pending.get(c.toolUseId)
          if (!entry || entry.candidate !== c || !c.selected || entry.consumed || !entry.current())
            throw Error('FRAME_EXPIRED')
          entry.consumed = true
          try {
            return Buffer.from(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength).toString(
              'base64',
            )
          } finally {
            entry.bytes.fill(0)
          }
        },
      })),
    )
  }
  drop(id: string, success = false) {
    const entry = this.#pending.get(id)
    if (!entry) return
    this.#pending.delete(id)
    entry.bytes.fill(0)
    try {
      const delivered = success && entry.consumed && entry.current()
      entry.settle(delivered)
      if (delivered) {
        this.#delivered.set(entry.frame, { timer: entry.timer, current: entry.current })
        return
      }
    } catch {
      /* A retired Host cannot receive delivery. */
    }
    clearTimeout(entry.timer)
  }
  clear(success = false) {
    for (const id of this.#pending.keys()) this.drop(id, success)
  }
}
