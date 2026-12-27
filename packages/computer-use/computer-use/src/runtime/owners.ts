import { randomUUID } from 'node:crypto'
import {
  actionDescription,
  actionRoute,
  actionSchema,
  routesTo,
  validateOperation,
} from '@agnes/cua/protocol'
import type { ProfileManagedInit } from '@agnes/extension-api'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import { readOptions } from '../read-options.js'
import { applicationCatalog, type Candidate } from './catalog.js'
import { ReviewScope } from './method-review.js'

type Lifecycle = NonNullable<ProfileManagedInit['nativeActionLifecycle']>
type Row = { review: ActionReviewPort; lifecycle: Lifecycle }
type ReviewTarget = { owner: ReturnType<typeof namespace>; row: Row }
export type BindingOptions = {
  instanceId: string
  local?: boolean
  schema?: boolean
  reviewScope: ReviewScope
  catalog?: ReturnType<typeof applicationCatalog>
  candidate?: Candidate
  selectionCurrent?: () => boolean
  retireSelection?: () => void
  ensureRunning?: boolean
  drained(unknown: boolean): void
}

function namespace(reviewScope = new ReviewScope()) {
  return {
    local: undefined as Row | undefined,
    reviewScope,
    catalog: applicationCatalog(),
    selections: new Map<string, Row>(),
    bindings: new Map<string, Row>(),
    denied: new Map<string, number>(),
    children: new Set<Row>(),
    touched: performance.now(),
  }
}

// A mount owns the profile, package and generation. Within it each principal
// has a separate discovery namespace. No lookup falls back to the active app.
export function desktopOwners(
  generation: string,
  integrity: string,
  current: () => boolean,
  retire: () => void,
  create: (options: BindingOptions) => Row,
  platform: 'darwin' | 'win32',
  diagnostics?: { local: boolean; sample: string },
): Row {
  const scope = readOptions(platform)
  const instanceId = randomUUID()
  const owners = new Map<string, ReturnType<typeof namespace>>()
  const calls = new WeakMap<ActionReviewCall, ReviewTarget>()
  const permits = new Map<string, { target: ReviewTarget; expires: number }>()
  const temporary = new WeakMap<Row, ReviewTarget>()
  const closing = new Set<Promise<void>>()
  const lifetime = new AbortController()
  let opened = false
  let uncertain = false
  const enabled = () => opened && !uncertain && !lifetime.signal.aborted && current()
  const children = () => Array.from(owners.values()).flatMap((o) => [...o.children])
  function live(target: ReviewTarget) {
    const pending = temporary.get(target.row)
    return enabled() && target.owner.children.has(target.row) && (!pending || pending === target)
  }
  function lookup(id: ActionReviewCall) {
    const target = calls.get(id)
    if (!target || !live(target)) throw Error('STALE_REVIEW')
    return target
  }
  function forget(owner: ReturnType<typeof namespace>, row: Row) {
    owner.children.delete(row)
    if (owner.local === row) owner.local = undefined
    for (const entries of [owner.selections, owner.bindings])
      for (const [key, item] of entries) if (item === row) entries.delete(key)
    for (const [key, item] of permits) if (item.target.row === row) permits.delete(key)
  }
  async function close(
    owner: ReturnType<typeof namespace>,
    row: Row,
    reason: Parameters<Lifecycle['close']>[0] = 'exit',
  ) {
    if (!owner.children.has(row)) return
    forget(owner, row)
    try {
      if ((await row.lifecycle.close(reason)).state !== 'settled') uncertain = true
    } catch {
      uncertain = true
    }
  }
  function releaseTemporary(target: ReviewTarget) {
    // A newer review may have taken over the selection, or published a handle.
    if (temporary.get(target.row) !== target) return
    temporary.delete(target.row)
    const done = close(target.owner, target.row)
    closing.add(done)
    return done.finally(() => closing.delete(done))
  }
  const lifecycle: Lifecycle = {
    async open(signal) {
      signal.throwIfAborted()
      if (!current() || lifetime.signal.aborted) throw Error('RESOURCE_RETIRED')
      opened = true
      signal.addEventListener('abort', () => lifetime.abort(), { once: true })
    },
    snapshot() {
      const states = children().map((row) => row.lifecycle.snapshot() as { paired: boolean; cleanup: string })
      return {
        enabled: enabled(),
        paired: states.some((x) => x.paired),
        cleanup: uncertain || states.some((x) => x.cleanup === 'unknown') ? 'unknown' : 'clear',
      }
    },
    async close(reason) {
      opened = false
      lifetime.abort()
      await Promise.all([
        ...closing,
        ...[...owners.values()].flatMap((o) => [...o.children].map((row) => close(o, row, reason))),
      ])
      owners.clear()
      permits.clear()
      if (!uncertain) retire()
      return { state: uncertain ? 'unknown' : 'settled' }
    },
  }
  const review: ActionReviewPort = {
    instanceId,
    generation,
    integrity,
    textModelParameters: () => actionSchema('text', scope),
    textModelDescription: () => actionDescription('text', scope),
    async prepare(id, input, signal, source, report) {
      if (!enabled() || id.generation !== generation || id.name !== 'computer_use')
        return { kind: 'deny', code: 'NOT_CURRENT' }
      if (!source) return { kind: 'deny', code: 'DIRECT_INPUT_REQUIRED' }
      signal.throwIfAborted()
      const op = validateOperation(input, id.imageInput ? 'vision' : 'text', scope)
      const key = JSON.stringify([id.org, id.actor, id.session, id.lane, id.definitionFingerprint])
      const now = performance.now()
      for (const [k, value] of owners) {
        if (value.children.size || now - value.touched < 120000) continue
        // Expire discovery data, but idle time cannot settle an attempted write.
        const { reviewScope } = value
        if (
          reviewScope.pending.size ||
          reviewScope.isolated ||
          reviewScope.sampleUsed ||
          reviewScope.inFlight
        )
          owners.set(k, namespace(reviewScope))
        else owners.delete(k)
      }
      const owner = owners.get(key) ?? namespace()
      owner.touched = now
      owners.set(key, owner)
      const route = actionRoute(op.method)
      const discovery = route === 'catalog'
      const schema = route === 'schema'
      const summary = route === 'summary' || schema
      const candidate = routesTo(op, 'selection')
        ? owner.catalog.resolveSelector(op.params.selector)
        : undefined
      if (candidate && owner.reviewScope.overlaps(candidate.strong ? candidate : undefined))
        return { kind: 'deny', code: 'VERIFY_REQUIRED' }
      const fixture = diagnostics && op.method === 'findApps' && op.params.query === diagnostics.sample
      const useLocal =
        (!!diagnostics?.local && !summary) ||
        fixture ||
        (op.method === 'getApp' && op.params.selector === 'selected' && !!owner.local)
      let row = useLocal
        ? owner.local
        : 'appHandle' in op.params
          ? owner.bindings.get(op.params.appHandle)
          : candidate
            ? owner.selections.get(candidate.app)
            : undefined
      const fresh = !row
      if (!row) {
        if (!summary && !discovery && !candidate) return { kind: 'deny', code: 'STALE_TARGET' }
        if (candidate && owner.denied.get(candidate.identity) === source.seq)
          return { kind: 'deny', code: 'ACCESS_CANCELLED' }
        if (owner.children.size >= 128) return { kind: 'deny', code: 'RESOURCE_BUSY' }
        row = create({
          instanceId,
          schema,
          reviewScope: owner.reviewScope,
          local: useLocal,
          drained(unknown) {
            if (unknown) uncertain = true
            if (row) forget(owner, row)
          },
          ...(discovery ? { catalog: owner.catalog } : {}),
          ...(candidate && {
            candidate,
            ensureRunning: !candidate.running,
            selectionCurrent: () => owner.catalog.resolve(candidate.app)?.binding === candidate.binding,
            retireSelection() {
              if (owner.selections.get(candidate.app) === row) owner.catalog.purge(candidate.app)
            },
          }),
        })
        owner.children.add(row)
        if (useLocal) owner.local = row
        if (candidate) owner.selections.set(candidate.app, row)
      }
      const target = { owner, row }
      if (fresh || temporary.has(row)) temporary.set(row, target)
      try {
        if (fresh) await row.lifecycle.open(lifetime.signal)
        calls.set(id, target)
        const decision = await row.review.prepare(id, input, signal, source, report)
        if (decision.kind === 'deny') {
          if (candidate && decision.code === 'ACCESS_CANCELLED')
            owner.denied.set(candidate.identity, source.seq)
          await releaseTemporary(target)
        } else if (useLocal) temporary.delete(row)
        return decision
      } catch (error) {
        if (candidate && error instanceof Error && error.message === 'ACCESS_CANCELLED')
          owner.denied.set(candidate.identity, source.seq)
        if (error instanceof Error && error.message === 'CLEANUP_FAILED') uncertain = true
        await releaseTemporary(target)
        signal.throwIfAborted()
        if (
          error instanceof Error &&
          [
            'TIMEOUT',
            'DESKTOP_UPDATE_REQUIRED',
            'PAIRING_INCOMPLETE',
            'DESKTOP_PEER_MISMATCH',
            'APP_ACCESS_TIMED_OUT',
            'STALE_TARGET',
            'WINDOW_NOT_EXPOSED',
            'AMBIGUOUS',
            'APP_APPROVAL_UNAVAILABLE',
            'APP_NOT_RUNNING',
            'ACCESS_CANCELLED',
            'PERMISSION_REQUIRED',
            'SESSION_LOCKED',
            'INPUT_ISOLATED',
            'DESKTOP_UNAVAILABLE',
            'DEVICE_UNAVAILABLE',
            'BLOCKED',
            'UNVERIFIED',
          ].includes(error.message)
        )
          return { kind: 'deny', code: error.message }
        throw error
      }
    },
    async present(id, ready, decision, signal) {
      const { review } = lookup(id).row
      if (!review.present) throw Error('UNVERIFIED')
      return review.present(id, ready, decision, signal)
    },
    recheck: (id, ...args) => lookup(id).row.review.recheck(id, ...args),
    commitCheck(id, ready) {
      const target = calls.get(id)
      return !!target && live(target) && target.row.review.commitCheck(id, ready)
    },
    async issuePermit(id, proof, signal) {
      const target = calls.get(id)
      if (!target) throw Error('STALE_REVIEW')
      try {
        const handle = await lookup(id).row.review.issuePermit(id, proof, signal)
        for (const [k, item] of permits) {
          if (item.expires > Date.now()) continue
          permits.delete(k)
          await releaseTemporary(item.target)
        }
        if (lookup(id) !== target) throw Error('STALE_REVIEW')
        permits.set(handle, { target, expires: Date.parse(proof.expiresAt) })
        return handle
      } catch (error) {
        await releaseTemporary(target)
        throw error
      }
    },
    invocation(handle) {
      const item = permits.get(handle)
      permits.delete(handle)
      if (!item) throw Error('STALE_REVIEW')
      const { target } = item
      const { owner, row } = target
      let call: ReturnType<ActionReviewPort['invocation']>
      try {
        if (!live(target) || item.expires <= Date.now()) throw Error('STALE_REVIEW')
        call = row.review.invocation(handle)
      } catch (error) {
        void releaseTemporary(target)
        throw error
      }
      return {
        async invoke(...args) {
          try {
            if (!live(target)) throw Error('STALE_REVIEW')
            const op = validateOperation(args[1], 'vision', scope)
            const value = await call.invoke(...args)
            if (
              op.method === 'getApp' &&
              live(target) &&
              value &&
              typeof value === 'object' &&
              'appHandle' in value &&
              typeof value.appHandle === 'string'
            ) {
              owner.bindings.set(value.appHandle, row)
              temporary.delete(row)
            }
            return value
          } finally {
            await releaseTemporary(target)
          }
        },
      }
    },
  }
  return { review, lifecycle }
}
