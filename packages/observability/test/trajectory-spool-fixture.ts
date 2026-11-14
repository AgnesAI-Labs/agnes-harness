import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type EventEnvelope, jcs, sha256Hex } from '@agnes/protocol'
import { openObserverContinuityStore } from '@agnes/system-node'
import { expect } from 'vitest'
import type { TrajectoryExecutionTarget, TrajectorySourceRow } from '../src/trajectory-delivery-contract.js'
import { projectTrajectory } from '../src/trajectory-project.js'
import { openTrajectorySpool } from '../src/trajectory-spool.js'
import type {
  TrajectoryHead,
  TrajectorySpoolOptions,
  TrajectorySpoolOwner,
  TrajectoryStageAdmission,
} from '../src/trajectory-spool-contract.js'
import { createUsageStorageBudget } from '../src/usage-budget.js'

const roots: string[] = [],
  stores: Array<{ close(): Promise<void> }> = []
export async function cleanup() {
  await Promise.all(stores.splice(0).map((store) => store.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
}
export function gate() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
export async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'trajectory-spool-'))
  roots.push(root)
  let head: TrajectoryHead | undefined
  let firstEver = true
  let now = 1700000000000
  const lifetime = new AbortController(),
    signal = lifetime.signal
  const outside = join(root, 'outside'),
    key = 'c'.repeat(64)
  const native = await openObserverContinuityStore({ root: outside, drainOnAbort: true }, signal)
  const owner: TrajectorySpoolOwner = {
    async inspect() {
      return {
        namespace: 'a'.repeat(64),
        continuityId: native.continuityId,
        bindingDigest: 'b'.repeat(64),
        inventory: 'complete',
        firstEver,
      }
    },
    async read(abort) {
      return native.read(key, abort)
    },
    async createExpectedAbsent(next, abort) {
      await native.writeIfAbsent(key, JSON.parse(jcs(next)), abort)
      head = next
    },
    async replaceExpected(expected, next, abort) {
      await native.write(key, JSON.parse(jcs(next)), abort, JSON.parse(jcs(expected)))
      head = next
    },
    async beginReconstruction() {
      throw Error('replayWindowUnknown')
    },
    async verifyStage() {
      throw Error('sourceUnavailable')
    },
    async verifyStored() {
      throw Error('sourceUnavailable')
    },
    async verifyPrepared() {
      throw Error('sourceUnavailable')
    },
    async verifyReceipt() {
      throw Error('sourceUnavailable')
    },
    async verifyAbandonment() {
      throw Error('sourceUnavailable')
    },
    async releasePin() {},
    async seekStart() {
      return { state: 'seekUnavailable' }
    },
  }
  const options: TrajectorySpoolOptions = {
    directory: join(root, 'spool'),
    budget: createUsageStorageBudget(),
    outsideFiles: [
      { account: 'head', path: join(outside, `${key}.json`), pendingDirectory: outside },
      { account: 'registry', path: join(outside, 'registry.json') },
    ],
    headAccount: 'head',
    registryAccount: 'registry',
    owner,
    now: () => now,
    signal,
  }
  let currentOptions = options
  const open = async () => {
    currentOptions = { ...options, budget: createUsageStorageBudget() }
    const store = await openTrajectorySpool(currentOptions)
    stores.push(store)
    return store
  }
  return {
    root,
    get options() {
      return currentOptions
    },
    owner,
    native,
    abortLifetime(reason: Error) {
      lifetime.abort(reason)
    },
    open,
    get head() {
      return head
    },
    set firstEver(value: boolean) {
      firstEver = value
    },
    set now(value: number) {
      now = value
    },
  }
}
export async function selection(
  f: Awaited<ReturnType<typeof fixture>>,
  seq = 6,
  epoch = 1,
  sourceOptions: {
    targetSeq?: number
    rows?: () => AsyncIterable<TrajectorySourceRow>
    acceptedThrough?: number
  } = {},
) {
  const signal = f.options.signal,
    bound = await f.owner.inspect(signal)
  const grant = {
    channel: 'trajectory' as const,
    destinationId: 'synthetic',
    streamId: 'stream',
    epoch,
    grantCut: 5,
    policyRevision: 1,
    rulesDigest: 'a'.repeat(64),
    rulesEventSeq: 1,
    continuityId: bound.continuityId,
  }
  const admission: TrajectoryStageAdmission = {
    sessionId: 'session',
    grant,
    fromSeq: seq,
    target: {
      seq: sourceOptions.targetSeq ?? seq,
      integrityDigest: 'c'.repeat(64),
      fixedSourceCut: sourceOptions.targetSeq ?? seq,
      fixedSourceDigest: 'c'.repeat(64),
      grantDigest: sha256Hex(jcs(grant)),
      rulesDigest: grant.rulesDigest,
      policyContextDigest: 'b'.repeat(64),
      ownerGeneration: 1,
    },
    policyContextDigest: 'b'.repeat(64),
    retentionReason: 'synthetic-pin',
  }
  let pinned = false,
    closed = false,
    opened = 0
  f.owner.verifyStage = async (value) => {
    expect(value).toEqual(admission)
    pinned = true
  }
  f.owner.verifyStored = async () => {
    if (!closed) throw Error('source still open')
  }
  const openAt = async (
    target: TrajectoryExecutionTarget = admission.target,
    coverage: number | null = sourceOptions.acceptedThrough ?? null,
    currentSecrets: readonly string[] = [],
  ) => {
    expect(pinned).toBe(true)
    closed = false
    opened++
    const rows = (async function* () {
      try {
        if (sourceOptions.rows) {
          yield* sourceOptions.rows()
          return
        }
        yield {
          event: {
            seq,
            ts: '2026-11-14T00:00:00.000Z',
            id: 'event',
            actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
            type: 'message/part',
            data: { text: 'hello' },
            lane: 'main',
            origin: 'system',
            trust: 'trusted',
          } satisfies EventEnvelope,
          integrityDigest: 'c'.repeat(64),
          eligibility: 'eligible' as const,
          exclusion: null,
        }
      } finally {
        closed = true
      }
    })()
    return {
      frames: projectTrajectory({
        range: { fromSeq: seq, target, ...(coverage === null ? {} : { acceptedThrough: coverage }) },
        rows,
        policy: {
          implementation: 'observer-mandatory-v1',
          rulesDigest: grant.rulesDigest,
          contextDigest: admission.policyContextDigest,
          privacy: { privateRoots: ['/synthetic/private'], memory: false },
          tainted: false,
          secrets: currentSecrets,
        },
        signal,
      }),
      async close() {
        expect(closed).toBe(true)
      },
    }
  }
  return {
    admission,
    open: () => openAt(),
    openAt,
    get pinned() {
      return pinned
    },
    get opened() {
      return opened
    },
  }
}

export function sourceRow(seq: number, text = 'hello', control = false): TrajectorySourceRow {
  return {
    event: {
      seq,
      ts: '2026-11-14T00:00:00.000Z',
      id: `synthetic-${seq}`,
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      type: control ? 'x/observer/prepared' : 'message/part',
      data: { text },
      lane: 'main',
      origin: 'system',
      trust: 'trusted',
    },
    integrityDigest: 'c'.repeat(64),
    eligibility: 'eligible',
    exclusion: control ? 'control' : null,
  }
}
