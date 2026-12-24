import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '@agnes/cua'
import type { ProfileManagedInit } from '@agnes/extension-api'
import type { ActionReviewPort } from '@agnes/extension-api/action-review'
import { connect } from './mac-connection.js'
import { afterHandoff } from './mac-handoff.js'
import type { HandoffViewer } from './mac-handoff-control.js'
import type { MacPayload } from './mac-install.js'
import { connectLocal } from './mac-local.js'
import { methodReview } from './mac-method-review.js'
import { type BindingOptions, macOwners } from './mac-owners.js'
import type { RowOrigin } from './origin.js'

type Authority = { integrity: string; current(): boolean }
type Lifecycle = NonNullable<ProfileManagedInit['nativeActionLifecycle']>
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('NATIVE_UNAVAILABLE')
}
// One managed resource per verified executable mount. The Host supplies both
// the package digest and a live grant check, never the optional plugin.
export function macNativeAction(
  payload: MacPayload,
  profile: string,
  home: string,
  viewer?: HandoffViewer | 'session',
) {
  const rows = new Map<string, ReturnType<typeof macOwners>>()
  return (origin: RowOrigin, authority: Authority) => {
    if (
      origin.packageId !== '@agnes/computer-use' ||
      origin.rowId !== 'ext:agnes.computer-use/main' ||
      origin.exportName !== 'main' ||
      origin.trustTier !== 'third-party' ||
      !origin.rowRevision ||
      !origin.mountIdentity ||
      !origin.snapshotId ||
      !authority.integrity ||
      !authority.current()
    )
      return
    const key = digest([origin.snapshotId, origin.rowRevision, origin.mountIdentity, authority.integrity])
    let row = rows.get(key)
    if (!row) {
      const retire = () => {
        rows.delete(key)
      }
      const local =
        payload.channel !== 'release' &&
        process.env.AGH_DESKTOP_CHILD !== '1' &&
        !existsSync(join(home, 'desktop-access.json'))
      row = macOwners(
        key,
        authority.integrity,
        () => authority.current(),
        retire,
        (options) => createRow(home, payload, profile, authority, key, viewer, options),
        local,
        payload.channel !== 'release',
      )
      rows.set(key, row)
    }
    return row
  }
}

function createRow(
  home: string,
  payload: MacPayload,
  profile: string,
  authority: Authority,
  generation: string,
  viewer: HandoffViewer | 'session' | undefined,
  options: BindingOptions,
) {
  const instanceId = options.instanceId
  const identity = { generation, instanceId, integrity: authority.integrity }
  const controller = new AbortController()
  let opened = false

  let uncertain = false
  const writes = options.writes
  type Session = Awaited<ReturnType<typeof connect>> | Awaited<ReturnType<typeof connectLocal>>
  let active: Session | undefined
  let connection = 0
  let pending: Promise<Session> | undefined
  let timer: NodeJS.Timeout | undefined
  const current = () => opened && !controller.signal.aborted && !uncertain && authority.current()
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(() => void drain(), 120000)
    timer.unref()
  }
  let detach: (() => void) | undefined
  let retiring: Promise<void> | undefined
  function drain() {
    if (retiring) return retiring
    clearTimeout(timer)
    retiring = Promise.resolve()
      .then(async () => {
        const session = active ?? (await pending?.catch(() => undefined))
        active = undefined
        pending = undefined
        try {
          await session?.close()
        } catch {
          uncertain = true
        }
      })
      .finally(() => {
        retiring = undefined
        opened = false
        detach?.()
        options.drained(uncertain)
      })
    return retiring
  }
  const lifecycle: Lifecycle = {
    async open(signal) {
      signal.throwIfAborted()
      check(!controller.signal.aborted && authority.current())
      opened = true
      const abort = () => {
        controller.abort()
        void drain()
      }
      signal.addEventListener('abort', abort, { once: true })
      detach = () => signal.removeEventListener('abort', abort)
    },
    snapshot: () => ({
      enabled: current(),
      paired: !!active && !active.summary && !active.parked(),
      cleanup: uncertain ? 'unknown' : 'clear',
    }),
    async close() {
      opened = false
      detach?.()
      controller.abort()
      await drain()
      return { state: uncertain ? 'unknown' : 'settled' }
    },
  }
  const review = methodReview(
    identity,
    writes,
    async (id, op, signal, report, reportSeq) => {
      check(current() && !retiring && !uncertain && afterHandoff(home, profile, id, reportSeq))
      if (!active) {
        const serial = ++connection
        const abort = AbortSignal.any([signal, controller.signal])
        pending = options.local
          ? connectLocal(
              payload,
              profile,
              home,
              authority.integrity,
              id,
              op,
              current,
              () => {
                if (serial === connection) void drain()
              },
              abort,
            )
          : connect(
              {
                payload,
                profile,
                identity,
                id,
                options,
                report,
                summary: op.method === 'getCapabilities',
                viewer,
                home,
                query: options.candidate?.bundle ?? (op.method === 'findApps' ? (op.params.query ?? '') : ''),
                current,
                stop: () => {
                  if (serial === connection) void drain()
                },
              },
              abort,
            )
        try {
          active = await pending
        } finally {
          pending = undefined
        }
      }
      check(active.owns(id) && current() && !retiring && !active.parked())
      if (op.method === 'handoff' && 'describe' in active) active.describe(id, reportSeq)
      touch()
      if (options.candidate) await report?.('target', options.candidate.name)
      return active.methods
    },
    current,
  )
  return {
    review: {
      ...review,
      invocation(token) {
        const call = review.invocation(token)
        return {
          async invoke(...args) {
            const value = await call.invoke(...args)
            if (
              value &&
              typeof value === 'object' &&
              'handoffId' in value &&
              typeof value.handoffId === 'string'
            ) {
              const session = active
              check(session && 'handoff' in session && current())
              clearTimeout(timer)
              // The method returns a waiting ticket. The user controls the parked session independently.
              void session.handoff(value.handoffId, args[0], controller.signal).then(drain, drain)
            }
            return value
          },
        }
      },
    } satisfies ActionReviewPort,
    lifecycle,
  }
}
