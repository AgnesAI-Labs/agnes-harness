import { randomUUID } from 'node:crypto'
import { validateDistribution } from '@agnes/cua/distribution'
import type {
  Change,
  ChangeContext,
  ChangeResult,
  HelperInstaller,
  InstallationStatus,
  Ref,
} from '@agnes/cua-contract'
import {
  type InstallationRecord,
  type InstallerOptions,
  insist,
  type Journal,
  type LockedStore,
  type Operation,
  Refusal,
  reconcile,
  sameRequest,
  validRef,
} from './journal.js'

export type { Distribution, DistributionTrust, VerifiedDistribution } from '@agnes/cua/distribution'
export { validateDistribution } from '@agnes/cua/distribution'
export { createPermissionGuide, type GuideBinding, type GuideOptions } from './guide.js'
export type { InstallationRecord, InstallerOptions, Journal, LockedStore, Operation } from './journal.js'

const unknown: InstallationStatus = {
  state: 'unknown',
  revision: 0,
  cleanup: 'unknown',
  activeLeases: 0,
  otherOwners: 0,
  inFlightWrites: 0,
}
function count(n: number) {
  return Number.isSafeInteger(n) && n >= 0
}
function checkRecord(r: InstallationRecord) {
  insist(
    validRef(r.installationId) &&
      count(r.revision) &&
      r.revision < Number.MAX_SAFE_INTEGER &&
      r.owners.every(validRef) &&
      new Set(r.owners).size === r.owners.length,
    'INSTALL_CONFLICT',
  )
  if (r.highWater)
    insist(
      count(r.highWater.sequence) &&
        r.highWater.sequence > 0 &&
        /^[a-f0-9]{64}$/u.test(r.highWater.digest) &&
        /^[a-f0-9]{64}$/u.test(r.highWater.sha256) &&
        validRef(r.highWater.build),
      'INSTALL_CONFLICT',
    )
  insist(
    r.current === null ? !r.owners.length : validRef(r.current) && r.highWater && r.owners.length,
    'INSTALL_CONFLICT',
  )
}
function mutable(status: InstallationStatus) {
  insist(
    ['absent', 'verified', 'damaged', 'incompatible'].includes(status.state) &&
      count(status.otherOwners) &&
      count(status.activeLeases) &&
      count(status.inFlightWrites),
    'INSTALL_CONFLICT',
  )
  insist(!status.activeChange, 'UPDATE_DEFERRED')
}
function idle(status: InstallationStatus, code: string) {
  insist(status.cleanup === 'clear' && status.activeLeases === 0 && status.inFlightWrites === 0, code)
}

async function readRelease(options: InstallerOptions, signal: AbortSignal) {
  const source = await options.distribution(signal)
  insist(source, 'NOT_BUNDLED')
  try {
    return {
      ...validateDistribution(source.input, source.trust),
      minimumSequence: source.trust.minimumSequence,
    }
  } catch {
    throw new Refusal('UNTRUSTED_DISTRIBUTION')
  }
}

function decide(op: Operation, r: InstallationRecord, s: InstallationStatus) {
  mutable(s)
  if (op.change === 'uninstall') {
    insist(r.current && r.owners.includes(op.owner), 'DENIED')
    return 'remove'
  }
  const offered = op.release
  insist(offered, 'NOT_BUNDLED')
  const old = r.highWater
  if (old) {
    const equal = old.sequence === offered.sequence
    insist(!equal || offered.digest === old.digest, 'RELEASE_CONFLICT')
    if (op.change === 'install' && s.state === 'verified') {
      insist(s.cleanup === 'clear', 'UPDATE_DEFERRED')
      return 'reuse'
    }
    insist(offered.sequence >= old.sequence, 'DOWNGRADE_REFUSED')
    if (op.change === 'upgrade' || op.change === 'rollback') insist(!equal, 'DOWNGRADE_REFUSED')
  }
  switch (op.change) {
    case 'install':
      insist(s.state === 'absent' && !r.current, 'REPAIR_REQUIRED')
      idle(s, 'UPDATE_DEFERRED')
      break
    case 'repair':
      insist(r.current && s.state === 'damaged' && old?.digest === offered.digest, 'REPAIR_REQUIRED')
      break
    case 'rollback':
    case 'upgrade':
      insist(r.current && (s.state === 'verified' || s.state === 'incompatible'), 'INCOMPATIBLE')
      break
  }
  return 'switch'
}

export function createHelperInstaller(
  options: InstallerOptions,
): HelperInstaller & { recover(): Promise<void> } {
  const { store, owner } = options
  // A failed full check invalidates same-generation metadata until verification succeeds.
  let failedVerification: Ref | undefined
  const pending = new Map<
    Ref,
    { change: Change; revision: number; proof: Ref | undefined; result: Promise<ChangeResult> }
  >()

  async function status(
    r: InstallationRecord,
    signal: AbortSignal,
    verify: boolean,
  ): Promise<InstallationStatus> {
    checkRecord(r)
    signal.throwIfAborted()
    const platform = options.createInstallation()
    const disk = await platform.inspect(signal)
    signal.throwIfAborted()
    const otherOwners = r.owners.filter((id) => id !== owner).length
    const base = { ...disk, revision: r.revision, otherOwners }
    if (disk.otherOwners !== otherOwners || !count(disk.activeLeases) || !count(disk.inFlightWrites))
      return { ...base, state: 'unknown' }
    if (disk.state === 'foreign' || disk.state === 'unknown') return base
    if (disk.revision !== r.revision) return { ...base, state: 'unknown' }
    if (!r.current) return disk.state === 'absent' ? base : { ...base, state: 'unknown' }
    if (disk.state === 'absent') return { ...base, state: 'damaged' }
    if (disk.state === 'verified' && disk.installedBuild !== r.highWater?.build)
      return { ...base, state: 'unknown' }
    if (!verify && disk.state === 'verified' && failedVerification === r.current)
      return { ...base, state: 'damaged' }
    if (verify && disk.state === 'verified') {
      try {
        await platform.verify(r.current, signal)
        signal.throwIfAborted()
        failedVerification = undefined
      } catch {
        signal.throwIfAborted()
        failedVerification = r.current
        return { ...base, state: 'damaged' }
      }
    }
    return base
  }

  async function view(signal: AbortSignal, verify = false) {
    try {
      return await store.locked(async (tx) => {
        const r = await tx.read()
        if (r.journal) return { ...unknown, revision: r.revision, activeChange: r.journal.change }
        return status(r, signal, verify)
      })
    } catch {
      signal.throwIfAborted()
      return { ...unknown }
    }
  }

  async function recover() {
    await store.locked(async (tx) => {
      const r = await tx.read()
      checkRecord(r)
      if (!r.journal) return
      insist(
        r.journal.phase === 'committed' || (await store.fenceAbandoned(r.journal)) === true,
        'UPDATE_DEFERRED',
      )
      await reconcile(options, tx, r)
    })
  }

  async function commit(tx: LockedStore, r: InstallationRecord, op: Operation, journal: Journal) {
    const remove = op.change === 'uninstall'
    const owners = remove ? r.owners.filter((id) => id !== owner) : Array.from(new Set([...r.owners, owner]))
    const current = owners.length ? (journal.candidate ?? r.current) : null
    const next: InstallationRecord = {
      ...r,
      owners,
      current,
      revision: r.revision + 1,
      highWater: journal.candidate ? op.release : r.highWater,
      last: op,
      journal: { ...journal, phase: 'committed' },
    }
    await tx.save(r.revision, next)
    await reconcile(options, tx, next)
  }

  async function perform(change: Change, ctx: ChangeContext, proof: Ref | undefined): Promise<boolean> {
    const { requestId, expectedRevision, signal } = ctx
    signal.throwIfAborted()
    insist(count(expectedRevision) && validRef(requestId) && ctx.owner === owner && validRef(owner), 'DENIED')
    if (change === 'uninstall' || change === 'rollback') insist(validRef(proof), 'DENIED')
    const r = await store.locked((tx) => tx.read())
    signal.throwIfAborted()
    checkRecord(r)
    if (r.last && sameRequest(r.last, ctx, change) && !r.journal) return false
    insist(expectedRevision === r.revision, 'STALE_REVISION')
    const retryRemoval =
      r.journal?.phase === 'removing' && change === 'uninstall' && r.journal.owner === owner
    insist(
      !r.journal || retryRemoval,
      r.journal?.phase === 'removing' ? 'REMOVAL_PENDING' : 'UPDATE_DEFERRED',
    )
    const source = change === 'uninstall' ? null : await readRelease(options, signal)
    const m = source?.manifest
    const release =
      source && m
        ? { build: m.helperBuild, sequence: m.releaseSequence, digest: source.digest, sha256: m.sha256 }
        : r.highWater
    signal.throwIfAborted()
    const op: Operation = {
      operationId: randomUUID(),
      installationId: r.installationId,
      owner,
      owners: r.owners,
      requestId,
      expectedRevision,
      change,
      release,
    }
    insist((await options.authorize(op, proof, signal)) === true, 'DENIED')
    let journal: Journal = { ...op, phase: 'prepared' }
    let reserved = false
    try {
      const decision = await store.locked(async (tx) => {
        const live = await tx.read()
        insist(
          live.revision === expectedRevision && live.installationId === op.installationId,
          'STALE_REVISION',
        )
        insist(
          !live.journal ||
            (retryRemoval && live.journal.phase === 'removing' && live.journal.owner === owner),
          'UPDATE_DEFERRED',
        )
        const before = await status(live, signal, true)
        const action = decide(op, live, before)
        signal.throwIfAborted()
        if (action === 'reuse') {
          insist(
            source && live.highWater && live.highWater.sequence >= source.minimumSequence,
            'INCOMPATIBLE',
          )
          if (live.owners.includes(owner)) return 'unchanged'
          await commit(tx, live, op, journal)
          return 'registered'
        }
        if (retryRemoval) {
          insist(
            live.journal &&
              live.journal.operationId === r.journal?.operationId &&
              (await store.fenceAbandoned(live.journal)) === true,
            'REMOVAL_PENDING',
          )
          await options.cleanup(live.journal)
          journal = { ...journal, phase: 'removing' }
        }
        await tx.save(expectedRevision, { ...live, journal })
        reserved = true
        return action
      })
      if (decision === 'unchanged' || decision === 'registered') return decision === 'registered'
      signal.throwIfAborted()
      const platform = options.createInstallation(source ?? undefined, op)
      if (source) {
        const candidate = await platform.stage(source.manifest, signal)
        signal.throwIfAborted()
        insist(validRef(candidate) && candidate !== r.current, 'INVALID_CANDIDATE')
        await platform.verify(candidate, signal)
        journal = { ...journal, candidate, phase: 'staged' }
        await store.locked(async (tx) => {
          await assertReserved(tx, op)
          await tx.save(expectedRevision, { ...r, journal })
        })
      }
      signal.throwIfAborted()
      const ticket = await options.drain(op, signal)
      const deferred = change === 'uninstall' ? 'REMOVAL_PENDING' : 'UPDATE_DEFERRED'
      insist(validRef(ticket), deferred)
      await store.locked(async (tx) => {
        await assertReserved(tx, op)
        const now = await status(r, signal, true)
        mutable(now)
        insist((await options.maintenanceValid(op, ticket, now)) === true, deferred)
        signal.throwIfAborted()
        if (change === 'uninstall') {
          insist(r.current, 'INSTALL_CONFLICT')
          if (!now.otherOwners) {
            idle(now, deferred)
            journal = { ...journal, phase: 'removing' }
            await tx.save(expectedRevision, { ...r, journal })
            signal.throwIfAborted()
            try {
              await platform.removeOwned(r.current, signal)
            } catch {
              throw new Refusal('REMOVAL_PENDING')
            }
          }
        } else {
          idle(now, deferred)
          insist(decide(op, r, now) === 'switch' && journal.candidate, 'INSTALL_CONFLICT')
          const candidate = journal.candidate
          await platform.verify(candidate, signal)
          signal.throwIfAborted()
          journal = { ...journal, phase: 'switching' }
          await tx.save(expectedRevision, { ...r, journal })
          signal.throwIfAborted()
          const previous = await platform.activate(candidate, signal)
          insist(validRef(previous), 'RECOVERY_REQUIRED')
          journal = { ...journal, previous, phase: 'activated' }
          await tx.save(expectedRevision, { ...r, journal })
          signal.throwIfAborted()
          await platform.verify(candidate, signal)
          signal.throwIfAborted()
          await platform.healthCheck(candidate, signal)
          signal.throwIfAborted()
          journal = { ...journal, phase: 'healthy' }
          await tx.save(expectedRevision, { ...r, journal })
          signal.throwIfAborted()
        }
        await commit(tx, r, op, journal)
      })
      return true
    } catch (error) {
      if (reserved) {
        try {
          await store.locked(async (tx) => {
            const live = await tx.read()
            if (live.journal?.operationId === op.operationId && live.journal.phase !== 'removing')
              await reconcile(options, tx, live)
          })
        } catch {
          throw new Refusal('RECOVERY_REQUIRED')
        }
      }
      throw error
    }
  }

  async function run(change: Change, ctx: ChangeContext, proof: Ref | undefined): Promise<ChangeResult> {
    let code: string | undefined
    let changed = false
    try {
      changed = await perform(change, ctx, proof)
    } catch (error) {
      code = error instanceof Refusal ? error.message : ctx.signal.aborted ? 'CANCELLED' : 'INSTALL_FAILED'
    }
    const status = await view(new AbortController().signal, !code && change !== 'uninstall')
    if (
      !code &&
      (status.state === 'unknown' ||
        status.state === 'foreign' ||
        (change !== 'uninstall' && (status.state !== 'verified' || status.cleanup !== 'clear')) ||
        (change === 'uninstall' && status.otherOwners === 0 && status.state !== 'absent'))
    ) {
      code = 'RECOVERY_REQUIRED'
    }
    try {
      await options.audit({ change, revision: status.revision, result: code ?? 'OK' })
    } catch {
      code ??= 'AUDIT_FAILED'
    }
    if (code)
      return {
        ok: false,
        status,
        code,
        retryable: ![
          'DENIED',
          'DOWNGRADE_REFUSED',
          'UNTRUSTED_DISTRIBUTION',
          'INSTALL_CONFLICT',
          'RELEASE_CONFLICT',
        ].includes(code),
      }
    return { ok: true, status, changed }
  }

  function change(action: Change, ctx: ChangeContext, proof?: Ref): Promise<ChangeResult> {
    if (ctx.owner !== owner)
      return Promise.resolve({ ok: false, status: unknown, code: 'DENIED', retryable: false })
    const key = ctx.requestId
    const current = pending.get(key)
    if (current) {
      if (current.revision === ctx.expectedRevision && current.change === action && current.proof === proof)
        return current.result
      return Promise.resolve({ ok: false, status: unknown, code: 'REQUEST_CONFLICT', retryable: false })
    }
    const result = run(action, { ...ctx }, proof).finally(() => pending.delete(key))
    pending.set(key, { change: action, revision: ctx.expectedRevision, proof, result })
    return result
  }
  return {
    inspect: (signal) => view(signal),
    verify: (signal) => view(signal, true),
    recover,
    install: (ctx) => change('install', ctx),
    upgrade: (ctx) => change('upgrade', ctx),
    repair: (ctx) => change('repair', ctx),
    uninstall: (ctx, confirmation) => change('uninstall', ctx, confirmation),
    rollback: (ctx, authorization) => change('rollback', ctx, authorization),
  }
}

async function assertReserved(tx: LockedStore, op: Operation) {
  const live = await tx.read()
  insist(
    live.revision === op.expectedRevision &&
      live.installationId === op.installationId &&
      live.journal &&
      live.journal.operationId === op.operationId &&
      live.journal.owner === op.owner &&
      live.journal.requestId === op.requestId &&
      live.journal.change === op.change,
    'STALE_REVISION',
  )
}
