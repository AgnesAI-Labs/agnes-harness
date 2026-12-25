import { randomUUID } from 'node:crypto'
import type { CuaResult } from '@agnes/cua/protocol'
import type { Call } from '@agnes/cua-contract'
import type { ActionReviewPort } from '@agnes/extension-api/action-review'
import type { desktopApproval } from './desktop-approval.js'

type Stage = Parameters<ReturnType<ActionReviewPort['invocation']>['invoke']>[3]
// WindowWait.run accepts at most two masked samples per pixel wait.
export const pixelWaitSamples = 2
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('STALE_TARGET')
}

// A screenshot may authorize pixel coordinates only after the exact frame
// reached the model. The grant and the window must still match at dispatch.
export function createVision(
  desktop: Pick<ReturnType<typeof desktopApproval>, 'confirm'> | undefined,
  current: () => boolean,
  readable: () => boolean,
  revision: () => number,
) {
  let imageOwner: string | undefined
  let active: { windowId: string; valid(): boolean; delivered: boolean } | undefined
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
    check(stage && result.mimeType === 'image/png')
    const bytes = Buffer.from(result.data, 'base64')
    const { pixelWidth: width, pixelHeight: height, windowId } = result
    check(
      bytes.length >= 45 &&
        bytes.length <= (stage.maxBytes ?? 4194304) &&
        Math.max(width, height) <= stage.maxEdge &&
        bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
        bytes.readUInt32BE(16) === width &&
        bytes.readUInt32BE(20) === height,
    )
    // The model normally spends several seconds generating the next step after
    // a capture. Keep the frame alive for the full bounded transient window so
    // it can still reach that next request and authorize frame coordinates.
    const until = Math.max(started + 7000, performance.now() + 9900)
    const valid = (): boolean =>
      active === entry && performance.now() < until && current() && revision() === grantRevision && readable()
    const entry = { windowId, valid, delivered: false }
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
          current: valid,
          settle(ok) {
            if (!valid()) return
            if (ok) entry.delivered = true
            else retire()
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
      throw error
    }
  }
  function requirePixels() {
    check(current())
    if (!readable()) throw Error('PERMISSION_REQUIRED')
  }

  return {
    retire,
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
