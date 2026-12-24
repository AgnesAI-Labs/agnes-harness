import type { Duplex } from 'node:stream'

type Approve = (signal: AbortSignal) => Promise<() => Promise<void>>

// The authenticated helper owns fd 5. Only a bound resume offer can send
// 2 before the final 1. The approval pipe and its contents cannot reset time.
export async function confirmPairing(
  confirmation: Duplex,
  signal: AbortSignal,
  approvalExpiresAt?: number,
  approve?: Approve,
) {
  signal.throwIfAborted()
  if (approvalExpiresAt !== undefined && (!approve || !Number.isSafeInteger(approvalExpiresAt)))
    throw Error('PAIRING_REQUIRED')
  const stop = new AbortController()
  const wait = AbortSignal.any([signal, stop.signal])
  const lost = () => stop.abort(Error('CONTROL_LOST'))
  const limit = approvalExpiresAt ?? Infinity
  let deadline = Math.min(Date.now() + 90_000, limit)
  let monotonic = performance.now() + 90_000
  let resumed = false
  let timer: NodeJS.Timeout | undefined
  function arm() {
    clearTimeout(timer)
    const left = Math.ceil(Math.min(deadline - Date.now(), monotonic - performance.now()))
    if (left <= 0) {
      stop.abort(Error(deadline === limit ? 'APP_ACCESS_TIMED_OUT' : 'PAIRING_REQUIRED'))
      return
    }
    timer = setTimeout(arm, Math.min(left, 2_147_483_647))
    timer.unref()
  }
  arm()
  wait.throwIfAborted()
  let ready!: () => void
  let aborted!: () => void
  const acknowledged = new Promise<void>((resolve) => {
    ready = resolve
  })
  const cancelled = new Promise<never>((_, reject) => {
    aborted = () => reject(wait.reason)
  })
  function receive(bytes: Buffer) {
    if (!Buffer.isBuffer(bytes) || !bytes.length || Date.now() >= deadline || performance.now() >= monotonic)
      return lost()
    let i = 0
    if (bytes[0] === 2 && !resumed && approvalExpiresAt !== undefined) {
      resumed = true
      deadline = approvalExpiresAt
      monotonic = performance.now() + (deadline - Date.now())
      arm()
      if (++i === bytes.length) return
    }
    if (bytes.length !== i + 1 || bytes[i] !== 1) return lost()
    detach()
    ready()
  }
  function detach() {
    confirmation.off('data', receive)
    confirmation.off('end', lost)
    confirmation.off('close', lost)
  }
  confirmation.on('data', receive)
  confirmation.once('end', lost)
  confirmation.once('close', lost)
  confirmation.once('error', lost)
  wait.addEventListener('abort', aborted, { once: true })
  try {
    const [, commit] = await Promise.race([
      Promise.all([
        acknowledged,
        Promise.resolve().then(() => {
          wait.throwIfAborted()
          return approve?.(wait)
        }),
      ]),
      cancelled,
    ])
    wait.throwIfAborted()
    if (approve && !commit) throw Error('PAIRING_REQUIRED')
    if (commit) await Promise.race([commit(), cancelled])
    wait.throwIfAborted()
  } catch (error) {
    stop.abort(error)
    throw error
  } finally {
    clearTimeout(timer)
    wait.removeEventListener('abort', aborted)
    detach()
    confirmation.off('error', lost)
  }
}
