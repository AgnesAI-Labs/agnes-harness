import { randomUUID } from 'node:crypto'
import { macScreenshotReviewMs } from '@agnes/cua'
import type { CuaResult } from '@agnes/cua/protocol'
import type { Call, Platform } from '@agnes/cua-contract'
import type { ActionReviewPort } from '@agnes/extension-api/action-review'
import type { desktopApproval } from './desktop-approval.js'

type Stage = Parameters<ReturnType<ActionReviewPort['invocation']>['invoke']>[3]
// WindowWait.run accepts at most two masked samples per pixel wait.
export const pixelWaitSamples = 2
function check(ok: unknown, code = 'STALE_TARGET'): asserts ok {
  if (!ok) throw Error(code)
}

// A screenshot may authorize pixel coordinates only after the exact frame
// reached the model. The grant and the window must still match at dispatch.
export function createVision(
  desktop: Pick<ReturnType<typeof desktopApproval>, 'confirm'> | undefined,
  current: () => boolean,
  readable: () => boolean,
  revision: () => number,
  platform: Platform,
) {
  let imageOwner: string | undefined
  let active:
    | { windowId: string; bounds: CuaResult<'screenshot'>['bounds']; valid(): boolean; delivered: boolean }
    | undefined
  function clearImage() {
    imageOwner = undefined
  }
  function retire() {
    active = undefined
  }
  function delivered(windowId: string) {
    return active?.windowId === windowId && active.delivered && active.valid()
  }
  const pixels = (call: Call) => current() && readable() && !!desktop && imageOwner === call.toolUseId

  async function publish(
    result: CuaResult<'screenshot'>,
    stage: Stage,
    grantRevision: number,
    started: number,
    signal: AbortSignal,
  ) {
    check(stage, 'IMAGE_DELIVERY_FAILED')
    check(result.mimeType === 'image/png', 'IMAGE_VALIDATION_FAILED')
    const bytes = Buffer.from(result.data, 'base64')
    const { pixelWidth: width, pixelHeight: height, windowId } = result
    check(
      bytes.length >= 45 &&
        bytes.length <= (stage.maxBytes ?? 4194304) &&
        Math.max(width, height) <= stage.maxEdge &&
        bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
        bytes.readUInt32BE(16) === width &&
        bytes.readUInt32BE(20) === height,
      'IMAGE_VALIDATION_FAILED',
    )
    // Image bytes expire independently. Only a delivered frame can leave
    // a coordinate reference, which never renews on an AX read.
    const until = Math.max(started + 7000, performance.now() + 9900)
    const receiptUntil = started + (platform === 'darwin' ? macScreenshotReviewMs : 30_000)
    let coordinateUntil = receiptUntil
    const valid = (): boolean => performance.now() < until && entry.valid()
    const entry = {
      windowId,
      bounds: { ...result.bounds },
      delivered: false,
      valid: (): boolean =>
        active === entry &&
        performance.now() < coordinateUntil &&
        current() &&
        revision() === grantRevision &&
        readable(),
    }
    active = entry
    try {
      check(valid())
      await stage(
        {
          bytes,
          frame: randomUUID(),
          width,
          height,
          grantRevision,
          until,
          receiptUntil,
          current: entry.valid,
          settle(ok) {
            if (!entry.valid()) return
            if (!ok) return retire()
            if (entry.delivered) return
            // Model latency must not consume the entire interaction window.
            // A repeated receipt can never renew an old observation.
            coordinateUntil = Math.min(receiptUntil, performance.now() + 30_000)
            entry.delivered = true
          },
        },
        signal,
      )
      signal.throwIfAborted()
      check(valid())
      // Keep only a per-invocation reader of the original masked PNG. The
      // model stage may mutate its copy and cannot grant history consent.
      if (Math.max(width, height) <= 320)
        return () => {
          signal.throwIfAborted()
          check(valid())
          return Buffer.from(result.data, 'base64')
        }
    } catch (error) {
      retire()
      signal.throwIfAborted()
      if (error instanceof Error && error.message === 'STALE_TARGET') throw error
      // Report the failing boundary without forwarding decoder or sink details.
      if (error instanceof Error && error.name === 'SafeImageError') throw Error('IMAGE_VALIDATION_FAILED')
      throw Error('IMAGE_DELIVERY_FAILED')
    }
  }
  function requirePixels() {
    check(current())
    if (!readable()) throw Error('PERMISSION_REQUIRED')
  }

  return {
    retire,
    reconcile(rows: CuaResult<'listWindows'>) {
      if (!active) return
      const { windowId, bounds } = active
      const row = rows.find((item) => item.windowId === windowId)
      if (
        !row ||
        row.metadataOnly ||
        !active.valid() ||
        row.bounds.x !== bounds.x ||
        row.bounds.y !== bounds.y ||
        row.bounds.width !== bounds.width ||
        row.bounds.height !== bounds.height
      )
        retire()
    },
    delivered,
    publish,
    pixels,
    clearImage,
    async allowPixelWait(toolUseId: string, signal: AbortSignal) {
      clearImage()
      // The Desktop's existing consent permits exactly one masked read.
      // Collect one per sample. No publishModel scope or image sink is used.
      for (let i = 0; i < pixelWaitSamples; i++) {
        requirePixels()
        if (!desktop || !(await desktop.confirm('readPixels', signal))) return false
      }
      requirePixels()
      imageOwner = toolUseId
      return true
    },
    async allowImage(toolUseId: string, signal: AbortSignal) {
      retire()
      clearImage()
      requirePixels()
      if (!desktop || !(await desktop.confirm('readPixels', signal))) return false
      requirePixels()
      if (!(await desktop.confirm('pixels', signal))) return false
      requirePixels()
      imageOwner = toolUseId
      return true
    },
  }
}
