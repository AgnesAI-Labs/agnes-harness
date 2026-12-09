import { fstatSync, fsyncSync, WriteStream } from 'node:fs'
import type { Writable } from 'node:stream'
import {
  acquireCommandOutputs,
  acquireOutputPipes,
  type DiagnosticWriteMethods,
  fdOutput,
  nativePending,
  OutputStall,
  STALL_MS,
} from './fd-output.js'
import { reportOutputAdmissionFailure } from './output-admission.js'
import { outputEndpoint } from './stream-endpoint.js'
import { streamReceipt } from './stream-receipts.js'

export { acquireOutputPipes, OutputStall } from './fd-output.js'

const isClosedPipe = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPIPE' || code === 'EOF'
}
const stalledOutputs = new WeakSet<NodeJS.WritableStream>()
const GRACE_MS = 250
const POLL_MS = 25

export function outputFlushDeadline(streams: Writable[], forced: boolean) {
  if (forced || streams.some((s) => stalledOutputs.has(s) || fdOutput(s)?.incomplete))
    return performance.now() + GRACE_MS
}

/** Healthy streams each get a no-progress window. Cleanup shares one absolute deadline. */
export async function flushOutputs(streams: Writable[], deadline?: number): Promise<boolean> {
  const groups = new Map<Writable | NonNullable<ReturnType<typeof fdOutput>>, Writable[]>()
  for (const stream of streams) {
    const key = fdOutput(stream) ?? stream
    const group = groups.get(key)
    if (group) group.push(stream)
    else groups.set(key, [stream])
  }
  const watches = Array.from(groups.values(), (group) => ({
    group,
    out: fdOutput(group[0]!),
    queued: 0,
    native: 0,
    lastProgress: performance.now(),
  }))
  while (true) {
    const now = performance.now()
    let wait = Infinity
    for (const watch of watches) {
      let queued = 0
      let native = 0
      if (watch.out?.failure) continue
      for (const stream of watch.group) {
        const receipt = streamReceipt(stream)
        if (receipt) {
          if (receipt.error) {
            if (receipt.allowClosedPipe && isClosedPipe(receipt.error)) continue
            return false
          }
          receipt.probe?.()
          watch.lastProgress = Math.max(watch.lastProgress, receipt.progress)
          queued += receipt.pending
          continue
        }
        if (stream.closed || stream.destroyed) continue
        queued += stream.writableLength
        native += nativePending(stream)
      }
      if (!watch.queued || queued < watch.queued || native < watch.native) watch.lastProgress = now
      watch.queued = queued
      watch.native = native
      watch.lastProgress = Math.max(watch.lastProgress, watch.out?.lastProgress ?? 0)
      if (queued) wait = Math.min(wait, (deadline ?? watch.lastProgress + STALL_MS) - now)
    }
    if (wait === Infinity) return !streams.some((s) => fdOutput(s)?.incomplete)
    if (wait <= 0) return false
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(POLL_MS, wait)))
  }
}

export async function withCommandOutput<
  T extends {
    stdout: NodeJS.WritableStream
    stderr: NodeJS.WritableStream
    nativeDiagnosticWrites?: DiagnosticWriteMethods
  },
>(io: T, run: (streams: T) => Promise<number>) {
  let lease: ReturnType<typeof acquireCommandOutputs<T>>
  try {
    lease = acquireCommandOutputs(io)
  } catch (error) {
    return reportOutputAdmissionFailure(error, io.stderr, io.nativeDiagnosticWrites)
  }
  let delivered: boolean | undefined
  try {
    const code = await run(lease.io)
    const deadline = outputFlushDeadline(lease.outputs, code !== 0)
    delivered = await flushOutputs(lease.outputs, deadline)
    if (delivered && (code === 129 || code === 130 || code === 143 || code === 124)) {
      const file =
        io.stdout === process.stdout || io.stdout instanceof WriteStream
          ? outputEndpoint(io.stdout)
          : undefined
      if (file && typeof file === 'object' && fstatSync(file.fd).isFile()) fsyncSync(file.fd)
    }
    if (code || delivered) return code
    lease.io.stderr.write('agh: output did not finish draining. Output is incomplete.\n')
    await flushOutputs(lease.outputs, deadline ?? outputFlushDeadline(lease.outputs, true))
    return 1
  } finally {
    try {
      delivered ??= await flushOutputs(lease.outputs, outputFlushDeadline(lease.outputs, true))
    } finally {
      await lease.release(!delivered)
    }
  }
}

/** Serialize frames and bound the time without write progress, including the final frame. */
export function printOutput(stream: NodeJS.WritableStream, onProgress?: () => void, onStall?: () => void) {
  const command =
    stream === process.stdout ? acquireCommandOutputs({ stdout: stream, stderr: process.stderr }) : undefined
  const release = command ? () => command.release(false) : acquireOutputPipes([stream])
  stream = command?.io.stdout ?? stream
  const out = fdOutput(stream)
  let deferredSession: (() => void) | undefined
  let pending = Promise.resolve()
  let failure: Error | undefined
  let closed = false
  let interrupted = false
  let forcedDeadline: number | undefined
  let exitOnStall: number | undefined
  let stalled = false
  let shortenWait: (() => void) | undefined
  let wake: (() => void) | undefined
  let notifyFailure!: (error: Error) => void
  const failed = new Promise<Error>((resolve) => {
    notifyFailure = resolve
  })
  const onError = (error: Error) => {
    if (error instanceof OutputStall) {
      if (!stalled && exitOnStall !== undefined) onStall?.()
      stalled = true
      if (!out) stalledOutputs.add(stream)
    }
    if (isClosedPipe(error)) closed = true
    else {
      failure ??= error
      notifyFailure(failure)
    }
    wake?.()
  }
  const stall = () => {
    if (out) out.stop()
    else onError(new OutputStall('stdout stopped draining. Output is incomplete.'))
  }
  const frame = (text: string) =>
    new Promise<void>((resolve) => {
      let timer = setTimeout(stall, interrupted ? GRACE_MS : STALL_MS)
      let progress: NodeJS.Timeout | undefined
      const refresh = () => {
        timer.refresh()
        onProgress?.()
      }
      out?.progress.add(refresh)
      shortenWait = () => {
        clearTimeout(timer)
        timer = setTimeout(stall, GRACE_MS)
      }
      const done = () => {
        out?.progress.delete(refresh)
        clearInterval(progress)
        clearTimeout(timer)
        if (wake === done) {
          wake = undefined
          shortenWait = undefined
        }
        resolve()
      }
      wake = done
      try {
        stream.write(text, (error) => {
          if (error) onError(error)
          else if (!out) onProgress?.()
          done()
        })
        let queued = nativePending(stream)
        const file = streamReceipt(stream as Writable)
        let accepted = file?.progress ?? 0
        if (!out && (queued || file) && wake === done) {
          progress = setInterval(() => {
            const remaining = nativePending(stream)
            file?.probe?.()
            const at = file?.progress ?? 0
            if (remaining < queued || at > accepted) refresh()
            accepted = at
            queued = remaining
          }, POLL_MS)
        }
      } catch (error) {
        onError(error as Error)
      }
    })
  out?.onFailure.add(onError)
  stream.on('error', onError)
  if (out?.failure) onError(out.failure)
  return {
    failed,
    announceSession(id: string, stderr: NodeJS.WritableStream & { isTTY?: boolean }) {
      const announce = () => stderr.write(`Session: ${id}\n`)
      // A redirected reader can deliberately close early. Keep the separate, noninteractive
      // session banner until its result was delivered; interactive and merged output stay live.
      if (out && !stderr.isTTY && out !== fdOutput(stderr)) deferredSession = announce
      else announce()
    },
    get exitOnStall() {
      return stalled ? exitOnStall : undefined
    },
    interrupt(code?: number) {
      if (forcedDeadline !== undefined) return
      if (code !== undefined) exitOnStall = code
      if (interrupted) return
      interrupted = true
      shortenWait?.()
    },
    forceDrain(code: number) {
      // One budget for the in-flight frame, interruption receipts and terminal frame together.
      if (forcedDeadline !== undefined) return forcedDeadline
      exitOnStall = code
      forcedDeadline = performance.now() + GRACE_MS
      const timer = setTimeout(stall, GRACE_MS)
      const clear = () => clearTimeout(timer)
      void pending.then(clear, clear)
      return forcedDeadline
    },
    write(text: string) {
      pending = pending.then(async () => {
        if (text && !closed && !failure) await frame(text)
      })
      return pending
    },
    async drained() {
      await pending
      if (failure) throw failure
    },
    async close() {
      try {
        if (!closed) deferredSession?.()
        await release()
      } finally {
        out?.onFailure.delete(onError)
        stream.off('error', onError)
      }
    },
  }
}
