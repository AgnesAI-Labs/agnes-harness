import { digest } from '@agnes/cua'
import type { ProfileManagedInit } from '@agnes/extension-api'
import type { ActionReviewPort } from '@agnes/extension-api/action-review'
import { connectDesktop } from './connection.js'
import { type Constraints, methodReview } from './method-review.js'
import { type RowOrigin, validOrigin } from './origin.js'
import { type BindingOptions, desktopOwners } from './owners.js'
import type { DesktopPlatform, DesktopSession, SessionScope } from './platform.js'
import { schemaReview } from './schema-review.js'

type Authority = { integrity: string; current(): boolean; constraints?: Constraints }
type Lifecycle = NonNullable<ProfileManagedInit['nativeActionLifecycle']>
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('NATIVE_UNAVAILABLE')
}
// One managed resource per verified executable mount. The Host supplies both
// the package digest and a live grant check, never the optional plugin.
export function createDesktopMount(profile: string, platform: DesktopPlatform) {
  const rows = new Map<string, ReturnType<typeof desktopOwners>>()
  return (origin: RowOrigin, authority: Authority) => {
    if (!validOrigin(origin) || !authority.integrity || !authority.current()) return
    const key = digest([origin.snapshotId, origin.rowRevision, origin.mountIdentity, authority.integrity])
    let row = rows.get(key)
    if (!row) {
      row = desktopOwners(
        key,
        authority.integrity,
        () => authority.current(),
        () => rows.delete(key),
        (options) => createRow(platform, profile, authority, key, options),
        platform.platform,
        platform.diagnostics?.select(),
      )
      rows.set(key, row)
    }
    return row
  }
}

function createRow(
  platform: DesktopPlatform,
  profile: string,
  authority: Authority,
  generation: string,
  options: BindingOptions,
) {
  const instanceId = options.instanceId
  const identity = { generation, instanceId, integrity: authority.integrity }
  const controller = new AbortController()
  let opened = false

  let uncertain = false
  let active: DesktopSession | undefined
  let connection = 0
  let pending: Promise<DesktopSession> | undefined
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
          try {
            await review.close()
          } finally {
            await session?.close()
          }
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
  let review: ReturnType<typeof methodReview>
  if (options.schema) {
    review = schemaReview(identity, platform, profile, current, touch)
    return { review, lifecycle }
  }
  review = methodReview(
    identity,
    options.reviewScope,
    async (id, op, signal, report, reportSeq) => {
      check(current() && !retiring && !uncertain && platform.afterHandoff(profile, id, reportSeq))
      if (!active) {
        const serial = ++connection
        const abort = AbortSignal.any([signal, controller.signal])
        const scope: SessionScope = {
          profile,
          identity,
          id,
          options,
          report,
          op,
          current,
          stop() {
            if (serial === connection) void drain()
          },
        }
        if (options.local) {
          check(platform.diagnostics)
          pending = platform.diagnostics.open(scope, abort)
        } else {
          pending = connectDesktop(platform, scope, abort)
        }
        try {
          active = await pending
        } finally {
          pending = undefined
        }
      }
      check(active.owns(id) && current() && !retiring && !active.parked())
      if (op.method === 'handoff') active.describe?.(id, reportSeq)
      touch()
      if (options.candidate) await report?.('target', options.candidate.name)
      return active.methods
    },
    current,
    platform.platform,
    platform.actionCatalog?.bind(platform),
    // Desktop may offer a human-once reopen only after signed empty discovery.
    // A supplied task policy (including one without that permission) takes precedence.
    authority.constraints ??
      (platform.platform === 'darwin' && !options.local ? () => ({ allowReopen: true }) : undefined),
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
              check(session?.handoff && current())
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
