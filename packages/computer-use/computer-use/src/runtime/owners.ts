import { randomUUID } from 'node:crypto'
import { actionDescription, actionSchema, validateOperation } from '@agnes/cua/protocol'
import type { ProfileManagedInit } from '@agnes/extension-api'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import { readOptions } from '../read-options.js'
import { applicationCatalog, type Candidate } from './catalog.js'
import { writeGuard } from './input.js'

type Lifecycle = NonNullable<ProfileManagedInit['nativeActionLifecycle']>
type Row = { review: ActionReviewPort; lifecycle: Lifecycle }
export type BindingOptions = {
  instanceId: string
  local?: boolean
  writes: ReturnType<typeof writeGuard>
  catalog?: ReturnType<typeof applicationCatalog>
  candidate?: Candidate
  selectionCurrent?: () => boolean
  ensureRunning?: boolean
  drained(unknown: boolean): void
}

function namespace() {
  return {
    local: undefined as Row | undefined,
    writes: writeGuard(),
    catalog: applicationCatalog(),
    selections: new Map<string, Row>(),
    bindings: new Map<string, Row>(),
    schemaRow: undefined as Row | undefined,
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
  const calls = new WeakMap<ActionReviewCall, Row>()
  const permits = new Map<string, { row: Row; expires: number }>()
  const lifetime = new AbortController()
  let opened = false
  let uncertain = false
  const enabled = () => opened && !uncertain && !lifetime.signal.aborted && current()
  const children = () => Array.from(owners.values()).flatMap((o) => [...o.children])
  function lookup(id: ActionReviewCall) {
    const row = calls.get(id)
    if (!row || !enabled()) throw Error('STALE_REVIEW')
    return row
  }
  function forget(owner: ReturnType<typeof namespace>, row: Row) {
    owner.children.delete(row)
    if (owner.local === row) owner.local = undefined
    if (owner.schemaRow === row) owner.schemaRow = undefined
    for (const entries of [owner.selections, owner.bindings])
      for (const [key, item] of entries) if (item === row) entries.delete(key)
    for (const [key, item] of permits) if (item.row === row) permits.delete(key)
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
      await Promise.all(
        [...owners.values()].flatMap((o) => [...o.children].map((row) => close(o, row, reason))),
      )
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
    textModelDescription: () => actionDescription('text'),
    async prepare(id, input, signal, source, report) {
      if (!enabled() || id.generation !== generation || id.name !== 'computer_use')
        return { kind: 'deny', code: 'NOT_CURRENT' }
      if (!source) return { kind: 'deny', code: 'DIRECT_INPUT_REQUIRED' }
      signal.throwIfAborted()
      const op = validateOperation(input, id.imageInput ? 'vision' : 'text', scope)
      const key = JSON.stringify([id.org, id.actor, id.session, id.lane, id.definitionFingerprint])
      const now = performance.now()
      for (const [k, value] of owners) {
        if (!value.children.size && now - value.touched >= 120000) owners.delete(k)
      }
      const owner = owners.get(key) ?? namespace()
      owner.touched = now
      owners.set(key, owner)
      const discovery = op.method === 'listApps' || op.method === 'findApps'
      const summary = op.method === 'getCapabilities'
      const candidate = op.method === 'getApp' ? owner.catalog.resolve(op.params.selector) : undefined
      const fixture = diagnostics && op.method === 'findApps' && op.params.query === diagnostics.sample
      const useLocal =
        (!!diagnostics?.local && !summary) ||
        fixture ||
        (op.method === 'getApp' && op.params.selector === 'selected' && !!owner.local)
      let row = useLocal
        ? owner.local
        : 'appHandle' in op.params
          ? owner.bindings.get(op.params.appHandle)
          : op.method === 'getActionSchema'
            ? owner.schemaRow
            : candidate
              ? owner.selections.get(candidate.app)
              : undefined
      if (!row) {
        if (!summary && !discovery && !candidate) return { kind: 'deny', code: 'STALE_TARGET' }
        if (candidate && owner.denied.get(candidate.identity) === source.seq)
          return { kind: 'deny', code: 'ACCESS_CANCELLED' }
        if (owner.children.size >= 128) return { kind: 'deny', code: 'RESOURCE_BUSY' }
        row = create({
          instanceId,
          writes: owner.writes,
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
          }),
        })
        owner.children.add(row)
        if (useLocal) owner.local = row
        if (candidate) owner.selections.set(candidate.app, row)
        await row.lifecycle.open(lifetime.signal)
      }
      calls.set(id, row)
      try {
        const decision = await row.review.prepare(id, input, signal, source, report)
        if (decision.kind === 'deny') {
          if (candidate && decision.code === 'ACCESS_CANCELLED')
            owner.denied.set(candidate.identity, source.seq)
          if (candidate || summary || discovery) await close(owner, row)
        }
        return decision
      } catch (error) {
        if (candidate && error instanceof Error && error.message === 'ACCESS_CANCELLED')
          owner.denied.set(candidate.identity, source.seq)
        if (error instanceof Error && error.message === 'CLEANUP_FAILED') uncertain = true
        if (candidate || summary || discovery) await close(owner, row)
        signal.throwIfAborted()
        if (
          error instanceof Error &&
          [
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
      const { review } = lookup(id)
      if (!review.present) throw Error('UNVERIFIED')
      return review.present(id, ready, decision, signal)
    },
    recheck: (id, ...args) => lookup(id).review.recheck(id, ...args),
    commitCheck: (id, ready) => enabled() && !!calls.get(id)?.review.commitCheck(id, ready),
    async issuePermit(id, proof, signal) {
      const row = lookup(id)
      const handle = await row.review.issuePermit(id, proof, signal)
      if (lookup(id) !== row) throw Error('STALE_REVIEW')
      for (const [k, item] of permits) if (item.expires <= Date.now()) permits.delete(k)
      permits.set(handle, { row, expires: Date.parse(proof.expiresAt) })
      return handle
    },
    invocation(handle) {
      const item = permits.get(handle)
      permits.delete(handle)
      if (!enabled() || !item || item.expires <= Date.now()) throw Error('STALE_REVIEW')
      const { row } = item
      const owner = [...owners.values()].find((o) => o.children.has(row))
      if (!owner) throw Error('STALE_REVIEW')
      const call = row.review.invocation(handle)
      return {
        async invoke(...args) {
          const op = validateOperation(args[1], 'vision', scope)
          try {
            const value = await call.invoke(...args)
            if (enabled() && owner.children.has(row)) {
              if (
                op.method === 'getApp' &&
                value &&
                typeof value === 'object' &&
                'appHandle' in value &&
                typeof value.appHandle === 'string'
              )
                owner.bindings.set(value.appHandle, row)
              if (op.method === 'listActions') owner.schemaRow = row
            }
            return value
          } finally {
            // A selector expires independently of the original app handle.
            // Keep the bound lease across discovery and new-instance launches.
            const abandoned =
              op.method === 'getApp' &&
              !owner.catalog.resolve(op.params.selector) &&
              !Array.from(owner.bindings.values()).includes(row)
            if (
              owner.local !== row &&
              (abandoned || ['listApps', 'findApps', 'getCapabilities'].includes(op.method))
            )
              await close(owner, row)
          }
        },
      }
    },
  }
  return { review, lifecycle }
}
