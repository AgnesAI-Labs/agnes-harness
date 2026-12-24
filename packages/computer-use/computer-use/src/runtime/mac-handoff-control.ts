import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Call, Handoff } from '@agnes/cua-contract'
import { executable } from './mac-files.js'
import type { createMacHandoffs } from './mac-handoff.js'
import { type HandoffCheck, handoffRecheck, requireHandoffView } from './mac-handoff-recheck.js'

type Store = ReturnType<typeof createMacHandoffs>
type Choice = 'continue' | 'pause' | 'cancel' | 'extend' | 'recheck'
type Control = {
  choose(record: Handoff, signal: AbortSignal): Promise<Choice>
  confirm(reason: Handoff['reason'], signal: AbortSignal): Promise<boolean>
  recheck(call: Call, signal: AbortSignal, current: () => Promise<boolean>): Promise<HandoffCheck>
}

// Host only. Supply the source to a trusted viewer for this exact tool
// invocation. Dispose or revoke it as soon as the viewer loses its scope.
export type HandoffViewer = (
  scope: Handoff['owner'] & { org: string; toolUseId: string },
  source: {
    revision: number
    reason: Handoff['reason']
    state: 'waiting_for_user' | 'paused'
    expiresAt: string
    revoked: AbortSignal
    request(revision: number, choice: Choice): Promise<void>
  },
) => { lifetime: AbortSignal; current(): boolean; dispose(): void }

export function viewerChoice(view: HandoffViewer, org: string, toolUseId: string): Control['choose'] {
  return async (h, signal) => {
    const { state, revision, expiresAt } = h
    signal.throwIfAborted()
    if (state !== 'waiting_for_user' && state !== 'paused') throw Error('STALE_HANDOFF')
    let resolve!: (choice: Choice) => void
    const pending = new Promise<Choice>((accept) => {
      resolve = accept
    })
    const cancel = () => resolve('cancel')
    const stop = new AbortController()
    let used = false
    let handle: ReturnType<HandoffViewer> | undefined
    const revoked = AbortSignal.any([signal, stop.signal])
    signal.addEventListener('abort', cancel, { once: true })
    try {
      handle = view(
        { ...h.owner, org, toolUseId },
        {
          revision,
          reason: h.reason,
          state,
          expiresAt,
          revoked,
          async request(rev, choice) {
            const valid =
              choice === 'cancel' ||
              choice === 'extend' ||
              (state === 'paused' ? choice === 'continue' : choice === 'pause' || choice === 'recheck')
            if (
              used ||
              revoked.aborted ||
              !handle ||
              handle.lifetime.aborted ||
              !handle.current() ||
              rev !== revision ||
              !valid ||
              Date.parse(expiresAt) <= Date.now()
            )
              throw Error('STALE_HANDOFF')
            used = true
            resolve(choice)
          },
        },
      )
      if (handle.lifetime.aborted || !handle.current()) return 'cancel'
      handle.lifetime.addEventListener('abort', cancel, { once: true })
      const action = await pending
      return !handle.lifetime.aborted && handle.current() ? action : 'cancel'
    } finally {
      stop.abort()
      signal.removeEventListener('abort', cancel)
      handle?.lifetime.removeEventListener('abort', cancel)
      handle?.dispose()
    }
  }
}

// inspect re-verifies the entire installed bundle. Only a fixed verb crosses
// the private pipe, never an account, credential or a model-provided string.
export async function chooseHandoff(
  app: string,
  inspect: () => { locked: boolean },
  h: Handoff,
  signal: AbortSignal,
): Promise<Choice> {
  if (inspect().locked) throw Error('CONTROL_LOST')
  signal.throwIfAborted()
  const verb = h.state === 'paused' ? '--handoff-paused' : '--handoff'
  const { stdout } = await promisify(execFile)(join(app, executable), [verb], {
    signal,
    env: {},
    maxBuffer: 4096,
    encoding: 'utf8',
  })
  const choice = stdout.trim()
  if (
    choice === 'cancel' ||
    choice === 'extend' ||
    choice === 'pause' ||
    choice === 'continue' ||
    choice === 'recheck'
  )
    return choice
  throw Error('CONTROL_LOST')
}

// The temporary lease is already closed. Matching the original application
// cannot prove that the account, window contents or recipient stayed the same.
// No provider payload or transferable handle belongs in the tool response.
const manualVerification = Object.freeze({
  target: 'rebound',
  page: 'unknown',
  login: 'unknown',
  account: 'unknown',
  conversation: 'unknown',
  recipientKind: 'unknown',
  canSend: false,
} as const)
export type HandoffVerification = typeof manualVerification

// One live invocation only. A persisted row never reconstructs this closure.
export async function controlHandoff(
  db: Store,
  owner: Call,
  id: string,
  control: Control,
  signal: AbortSignal,
) {
  let h = await db.loadHandoff(owner, id)
  if (h.revision !== 1 || h.state !== 'waiting_for_user' || h.cancelEpoch !== owner.cancelEpoch)
    return { state: h.state, next: 'stop' }
  const context = () => ({ ...owner, cancelEpoch: h.cancelEpoch })
  const move = (to: Handoff['state']) => db.advance(context(), id, h.revision, h.cancelEpoch, to)
  let checked: HandoffCheck | undefined
  try {
    while (h.state === 'waiting_for_user' || h.state === 'paused') {
      const remaining = Date.parse(h.expiresAt) - Date.now()
      if (remaining <= 0) break
      const timed = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 2147483647))])
      timed.throwIfAborted()
      const choice = await control.choose(structuredClone(h), timed)
      timed.throwIfAborted()
      if (choice === 'cancel') {
        h = await move('cancelled')
        break
      }
      if (choice === 'extend') {
        h = db.extend(context(), h)
        continue
      }
      if (choice === 'pause' && h.state === 'waiting_for_user') {
        h = await move('paused')
        continue
      }
      if (choice === 'continue' && h.state === 'paused') h = await move('waiting_for_user')
      else if (choice !== 'recheck' || h.state !== 'waiting_for_user') throw Error('STALE_HANDOFF')
      if (h.state !== 'waiting_for_user') break
      const call = context()
      const claim = db.resolver(call, async (record, abort, current) => {
        h = record
        // The original visible Desktop must still confirm. A yes is only
        // permission to check, never a login or business receipt.
        if (!(await control.confirm(h.reason, abort))) {
          h = await move('cancelled')
          return
        }
        if (!(await current()) || abort.aborted) return
        const outcome = await control.recheck(call, abort, current)
        if ((await current()) && !abort.aborted) {
          h = await move(outcome === 'cancelled' ? 'cancelled' : 'paused')
          checked = outcome
        }
      })
      await claim(id, h.revision, 'continue', timed)
      break
    }
  } catch (error) {
    // A local dialog or Desktop disappearing must never authorize a recheck.
    signal.throwIfAborted()
    if (
      Date.parse(h.expiresAt) > Date.now() &&
      !(
        error instanceof Error &&
        ['STALE_HANDOFF', 'PAIRING_INCOMPLETE', 'CONTROL_LOST'].includes(error.message)
      )
    )
      throw error
  } finally {
    // Only clean up our own revision. Never cancel a concurrent claimant.
    const latest = await db.loadHandoff(owner, id)
    if (
      latest.revision === h.revision &&
      (latest.state === 'resuming' ||
        latest.state === 'waiting_for_user' ||
        (latest.state === 'paused' && (signal.aborted || !checked)))
    ) {
      h = await move('cancelled')
    } else {
      if (latest.revision !== h.revision || latest.cancelEpoch !== h.cancelEpoch) checked = undefined
      h = latest
    }
  }
  const next = checked && h.state === 'paused' ? checked : 'stop'
  return { state: h.state, next, ...(next === 'manual' ? { verification: manualVerification } : {}) }
}

export function waitForMacExit(exited: Promise<void>, timeout: number, error: Error) {
  return new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(error), timeout)
    void exited.then(() => {
      clearTimeout(deadline)
      resolve()
    })
  })
}

// Retire the original execution channel before opening human controls.
// The old lease must never overlap the temporary read-only recheck.
export async function parkMacSession(
  db: Store,
  owner: Call,
  id: string,
  signal: AbortSignal,
  scope: Parameters<typeof handoffRecheck>[0] &
    Pick<Control, 'choose' | 'confirm'> & {
      exited: Promise<void>
      release(): Promise<void>
      viewer: HandoffViewer | undefined
    },
) {
  try {
    await scope.release()
    await waitForMacExit(scope.exited, 3000, Error('CLEANUP_FAILED'))
  } catch (error) {
    await db.advance(owner, id, 1, owner.cancelEpoch, 'cancelled')
    throw error
  }
  const choose = scope.viewer ? viewerChoice(scope.viewer, scope.id.org, scope.toolUseId) : scope.choose
  return controlHandoff(
    db,
    owner,
    id,
    {
      async choose(h, abort) {
        if (scope.candidate?.app !== h.appIdentity) throw Error('STALE_HANDOFF')
        await requireHandoffView(scope, abort)
        const action = await choose(h, abort)
        if (action !== 'cancel') await requireHandoffView(scope, abort)
        return action
      },
      confirm: scope.confirm,
      async recheck(call, abort, current) {
        const result = await handoffRecheck(scope)(call, abort, current)
        if (result !== 'cancelled' && (await current())) await requireHandoffView(scope, abort)
        return result
      },
    },
    signal,
  )
}
