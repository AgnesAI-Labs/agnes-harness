import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import type { Call, Lease } from '@agnes/cua-contract'
import { type DesktopStamp, macControlStamp } from '@agnes/cua-macos'
import type { ActionReviewCall } from '@agnes/extension-api/action-review'
import { desktopLocator, macApproval } from './mac-approval.js'
import { applicationCatalog, type Candidate, readCatalog } from './mac-catalog.js'
import { openMacChannel } from './mac-channel.js'
import { executable } from './mac-files.js'
import type { VerifiedMac } from './mac-session.js'

type Scope = {
  home: string
  id: ActionReviewCall
  integrity: string
  candidate: Candidate | undefined
  toolUseId: string
  verified: VerifiedMac & { desktopControl?: DesktopStamp }
  retired: { lease: Lease; has(ref: string): boolean }
  handoffCurrent(signal: AbortSignal): Promise<boolean>
  readable(): boolean
}

export type HandoffCheck = 'cancelled' | 'unverified' | 'reselect' | 'manual'

// Keep a connection-local deny list even after a new enumeration or launch
// has invalidated the earlier bindings. Never persist or evict a retired ref.
export function handoffReferences() {
  const seen = new Set<string>()
  function remember(ref: string) {
    if (seen.size <= 4096) seen.add(ref)
  }
  return {
    remember,
    has: (ref: string) => seen.size > 4096 || seen.has(ref),
  }
}

// The original lease is closed during handoff. Never acquire a newer control stamp on resume.
export async function requireHandoffView(scope: Scope, signal: AbortSignal) {
  const stamp = scope.verified.desktopControl
  if (
    !stamp ||
    signal.aborted ||
    !(await scope.handoffCurrent(signal)) ||
    signal.aborted ||
    !scope.readable()
  )
    throw Error('STALE_HANDOFF')
  const latest = macControlStamp(join(scope.verified.app, executable))
  if (latest.instance !== stamp.instance || latest.controlEpoch !== stamp.controlEpoch)
    throw Error('STALE_HANDOFF')
}

// The original reference is not valid on a new connection. Read the native
// catalog without a grant, then bind a fresh reference to the original identity
// only. A signed selection must still confirm the exact record after preflight.
async function rediscover(scope: Scope, socket: string, signal: AbortSignal) {
  const original = scope.candidate
  if (!original?.strong) return
  const rows = await readCatalog(scope.verified.app, socket, 'listApps', signal)
  signal.throwIfAborted()
  const matches = rows.filter((row) => row.identity === original.identity)
  const match = matches[0]
  if (
    matches.length !== 1 ||
    !match ||
    match.bundle !== original.bundle ||
    match.running !== true ||
    match.strong !== true ||
    (original.running && match.binding !== original.binding)
  )
    return
  const catalog = applicationCatalog()
  const apps = catalog.apps(rows, null)
  for (const { id: app } of apps) {
    const candidate = catalog.resolve(app)
    if (candidate?.identity === original.identity && app !== original.app && !scope.retired.has(app))
      return candidate
  }
}

export function handoffRecheck(scope: Scope) {
  const { home, id, integrity, verified } = scope
  return async (owner: Call, signal: AbortSignal, current: () => Promise<boolean>): Promise<HandoffCheck> => {
    const stop = new AbortController()
    const abort = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(110000)])
    const disconnected = () => stop.abort()
    let close: (() => void) | undefined
    try {
      const active = async () => {
        await requireHandoffView(scope, abort)
        if (!(await current()) || abort.aborted) throw Error('STALE_HANDOFF')
      }
      await active()
      const locator = desktopLocator(home)
      if (!locator || locator.mode !== owner.permissionMode) return 'unverified'
      const candidate = await rediscover(scope, locator.socket, abort)
      await active()
      if (!candidate) return 'reselect'
      const route = macApproval(
        home,
        { ...id, toolUseId: scope.toolUseId },
        candidate.bundle,
        integrity,
        disconnected,
        owner.profile,
        candidate,
        false,
      )
      if (!route || route.mode !== owner.permissionMode || route.desktopSocket !== locator.socket)
        return 'unverified'
      close = route.close
      await route.preflight(abort)
      await active()
      const call = { ...owner, toolUseId: randomUUID(), cancelEpoch: owner.cancelEpoch + 1 }
      const live = () => !abort.aborted && route.current() && scope.readable()
      const channel = await openMacChannel(
        verified,
        { kind: 'desktop', approve: route.approve, onExit: disconnected },
        call,
        abort,
        live,
        route.grantRevision,
      )
      try {
        const { lease } = channel
        if (lease.id === scope.retired.lease.id || lease.connection === scope.retired.lease.connection)
          throw Error('STALE_HANDOFF')
        const grant = route.grantRevision()
        const verify = async () => {
          if (!live() || !(await route.handoffCurrent(abort))) throw Error('STALE_HANDOFF')
          await active()
          if (!live() || route.grantRevision() !== grant) throw Error('STALE_HANDOFF')
        }
        await verify()
        const result = await channel.operate(
          { method: 'getApp', params: { selector: candidate.app } },
          randomUUID(),
          randomUUID(),
          abort,
        )
        await verify()
        if (
          !('running' in result) ||
          !result.running ||
          scope.retired.has(result.appHandle) ||
          (result.bundleId && result.bundleId !== candidate.bundle)
        )
          return 'reselect'
        const appHandle = result.appHandle
        async function windowSelection() {
          const rows = await channel.operate(
            { method: 'listWindows', params: { appHandle } },
            randomUUID(),
            randomUUID(),
            abort,
          )
          await verify()
          if (!Array.isArray(rows) || rows.length !== 1) return
          const row = rows[0]
          if (
            !row ||
            typeof row !== 'object' ||
            !('windowId' in row) ||
            !row.isOnScreen ||
            row.onCurrentSpace !== true ||
            scope.retired.has(row.windowId)
          )
            return
          return row
        }
        const first = await windowSelection()
        if (!first || !equal(first, await windowSelection())) return 'reselect'
        // Enumeration cannot attest login, destination, or page sensitivity.
        return 'manual'
      } finally {
        await channel.close()
      }
    } catch (error) {
      if (
        abort.aborted ||
        (error instanceof Error &&
          ['ACCESS_CANCELLED', 'STALE_HANDOFF', 'STALE_TARGET'].includes(error.message))
      )
        return 'cancelled'
      return 'unverified'
    } finally {
      close?.()
    }
  }
}
