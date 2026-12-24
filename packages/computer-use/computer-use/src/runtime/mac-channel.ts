import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import { type CuaOperation, validateActionResult, validateOperation } from '@agnes/cua/protocol'
import type { Call, Connection, Lease, MethodCall } from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import {
  createProvider,
  type DesktopStamp,
  type DevelopmentTarget,
  macDevelopmentDial,
} from '@agnes/cua-macos'
import { macArchitecture } from './mac-install.js'
import type { VerifiedMac } from './mac-session.js'

// One authenticated lease. Only the exact in-flight operation can be signed,
// and only while its original authority is still live.
export async function openMacChannel(
  install: VerifiedMac & { desktopControl?: DesktopStamp },
  target: DevelopmentTarget,
  owner: Call,
  signal: AbortSignal,
  current: () => boolean,
  revision: () => number,
) {
  let active: Lease | undefined
  let pending: MethodCall | undefined
  let inFlight = false
  function grantCurrent(lease: Lease, rev: number) {
    return !!active && equal(lease, active) && current() && rev > 0 && rev === revision()
  }
  const provider = createProvider(
    macDevelopmentDial(
      {
        ...install,
        grantCurrent,
        consumeMethod(lease, call) {
          if (!pending || !equal(pending, call) || !grantCurrent(lease, call.grantRevision)) return false
          pending = undefined
          return true
        },
      },
      target,
    ),
  )
  const conn = await provider.connect(
    {
      platform: 'darwin',
      arch: macArchitecture(),
      protocol: nativeProtocol,
      device: owner.device,
      desktop: owner.desktop,
      helperBuild: install.helperBuild,
      manifestDigest: install.manifestDigest,
    },
    signal,
  )
  let closing: Promise<void> | undefined
  function close() {
    const lease = active
    active = undefined
    pending = undefined
    closing ??= release(conn, lease)
    return closing
  }
  try {
    const start = performance.now()
    const lease = await conn.open(owner, signal)
    active = lease
    signal.throwIfAborted()
    if (
      !(start + lease.ttlMs > performance.now()) ||
      lease.epoch !== owner.cancelEpoch ||
      !grantCurrent(lease, revision())
    )
      throw Error('STALE_TARGET')
    return {
      lease: active,
      ...(conn.feedback ? { feedback: conn.feedback.bind(conn) } : {}),
      close,
      async operate(
        input: CuaOperation,
        toolUseId: string,
        operationId: string,
        abort: AbortSignal,
        destination?: MethodCall['destination'],
      ) {
        abort.throwIfAborted()
        const op = structuredClone(validateOperation(input))
        if (destination === 'sample' && (target.kind !== 'sample' || !target.review))
          throw Error('UNVERIFIED')
        if (destination === 'history' && op.method !== 'screenshot') throw Error('INVALID_REQUEST')
        const grantRevision = revision()
        if (inFlight || !grantCurrent(lease, grantRevision)) throw Error('STALE_REVIEW')
        const call = Object.freeze({
          ...(destination ? { destination } : {}),
          request: JSON.stringify(op),
          toolUseId,
          grantRevision,
          cancelEpoch: lease.epoch,
          operationId,
          permit: randomUUID(),
        })
        inFlight = true
        pending = call
        try {
          const value = await conn.operate(lease, call, abort)
          abort.throwIfAborted()
          if (pending || !grantCurrent(lease, grantRevision)) throw Error('STALE_REVIEW')
          return validateActionResult(op, value)
        } finally {
          pending = undefined
          inFlight = false
        }
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

async function release(conn: Connection, lease?: Lease) {
  try {
    if (lease) {
      const result = await conn.close(lease, AbortSignal.timeout(3000))
      if (
        result.cleanup !== 'clear' ||
        result.epoch !== lease.epoch ||
        !Array.isArray(result.inFlight) ||
        result.inFlight.length
      )
        throw Error('CLEANUP_FAILED')
    }
  } catch (error) {
    throw Error('CLEANUP_FAILED', { cause: error })
  } finally {
    await conn.dispose()
  }
}
