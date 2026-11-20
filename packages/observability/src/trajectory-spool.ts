import { randomUUID } from 'node:crypto'
import { join, sep } from 'node:path'
import { jcs } from '@agnes/protocol'
import { createIngestManifest } from './ingest-contract.js'
import type {
  TrajectoryEnrollment,
  TrajectorySpool,
  TrajectorySpoolOptions,
  TrajectoryStored,
} from './trajectory-spool-contract.js'
import { reserveTrajectoryDraft, trajectoryHeadOwner } from './trajectory-spool-head.js'
import { openTrajectoryPayload } from './trajectory-spool-payload.js'
import { reconstructTrajectory } from './trajectory-spool-reconstruction.js'
import { finishTrajectoryRecovery, verifyTrajectoryCatalog } from './trajectory-spool-recover-operation.js'
import { readTrajectoryTransition } from './trajectory-spool-recovery.js'
import { trajectorySeekPage } from './trajectory-spool-seek.js'
import {
  admission,
  binding,
  closed as closedValue,
  draft,
  enrollment,
  grant,
  hex,
  qKey,
  qPrefix,
  same,
  snapshot,
  stored,
  time,
  valueDigest,
} from './trajectory-spool-values.js'
import type { CheckpointedControl } from './usage-checkpoint-contract.js'
import { openCheckpointedControl, openUsageControl } from './usage-control.js'
import { inventoryUsageStorage } from './usage-inventory.js'
import { isMissing, usageFailure } from './usage-journal.js'

export async function openTrajectorySpool(input: TrajectorySpoolOptions): Promise<TrajectorySpool> {
  const options = { ...input, outsideFiles: input.outsideFiles.map((file) => ({ ...file })) }
  const lifetime = new AbortController(),
    signal = AbortSignal.any([options.signal, lifetime.signal])
  signal.throwIfAborted()
  const { owner, budget, directory } = options
  for (const name of [
    'inspect',
    'read',
    'createExpectedAbsent',
    'replaceExpected',
    'verifyStage',
    'verifyStored',
    'verifyPrepared',
    'verifyReceipt',
    'verifyAbandonment',
    'releasePin',
    'seekStart',
    'beginReconstruction',
  ] as const)
    if (typeof owner?.[name] !== 'function') throw usageFailure('trajectoryOwnerUnavailable')
  const outside = options.outsideFiles.find((file) => file.account === options.headAccount)
  if (
    !outside?.pendingDirectory ||
    options.registryAccount === options.headAccount ||
    !options.outsideFiles.some((file) => file.account === options.registryAccount) ||
    new Set(options.outsideFiles.map((f) => f.path)).size !== options.outsideFiles.length ||
    options.outsideFiles.some((f) => f.path.startsWith(directory + sep))
  )
    throw usageFailure('usageInventoryRequired')
  const controlDirectory = join(directory, 'control'),
    catalogDirectory = join(directory, 'catalog'),
    payloadDirectory = join(directory, 'payload')
  await inventoryUsageStorage({
    budget,
    directories: [controlDirectory, catalogDirectory, payloadDirectory],
    files: options.outsideFiles,
    signal,
  })
  if (
    budget.account(options.registryAccount).used === 0 &&
    [options.headAccount, controlDirectory, catalogDirectory, payloadDirectory].some(
      (account) => budget.account(account).used > 0,
    )
  ) {
    budget.account(options.registryAccount).quarantine()
    throw usageFailure('replayWindowUnknown')
  }
  const bound = binding(await owner.inspect(signal))
  const heads = await trajectoryHeadOwner({
    owner,
    binding: bound,
    quota: budget.quota,
    account: budget.account(options.headAccount),
    signal,
  })
  // This owner remains alive through reconstruction's original ready/negative-intent repair.
  const controlLifetime = new AbortController()
  const control = await openUsageControl({
    directory: controlDirectory,
    budget,
    signal: controlLifetime.signal,
  })
  let catalog: CheckpointedControl | undefined,
    payload: Awaited<ReturnType<typeof openTrajectoryPayload>> | undefined
  const drain = async (original: readonly unknown[] = []) => {
    const failures = [...original] // At most original failure plus the three fixed components.
    for (const [account, close] of [
      [payloadDirectory, () => payload?.close()],
      [catalogDirectory, () => catalog?.close()],
      [controlDirectory, () => control.close()],
    ] as const) {
      try {
        await close()
      } catch (error) {
        budget.account(account).quarantine()
        failures.push(error)
      }
    }
    controlLifetime.abort(Error('trajectorySpoolClosed'))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'trajectorySpoolUnavailable')
  }
  const current = () => {
    const h = heads.current
    if (!h) throw usageFailure('replayWindowUnknown')
    return h
  }
  try {
    const markerKey = `trajectory-enrollment/${bound.namespace}`
    const found = await control.get<unknown>(markerKey)
    let marker = found === undefined ? undefined : enrollment(found, bound)
    const prior = heads.current
    if (prior) {
      if (marker && marker.enrollmentId !== prior.enrollmentId) throw usageFailure('replayWindowUnknown')
    } else {
      if (marker?.phase === 'ready' || !bound.firstEver) throw usageFailure('replayWindowUnknown')
      if (!marker) {
        marker = snapshot<TrajectoryEnrollment>(
          {
            version: 1,
            enrollmentId: randomUUID(),
            continuityId: bound.continuityId,
            bindingDigest: bound.bindingDigest,
            phase: 'intent',
          },
          1023,
        )
        await control.set(markerKey, marker)
      }
    }
    const reconstructed = prior
      ? await reconstructTrajectory({
          options,
          head: prior,
          marker,
          markerKey,
          control,
          heads,
          catalogDirectory,
          payloadDirectory,
          signal,
        })
      : undefined
    if (reconstructed) {
      catalog = reconstructed.catalog
      payload = reconstructed.files
      const rebuilt = current()
      marker = {
        version: 1,
        enrollmentId: rebuilt.enrollmentId,
        continuityId: rebuilt.continuityId,
        bindingDigest: rebuilt.bindingDigest,
        phase: 'ready',
      }
    } else {
      try {
        catalog = await openCheckpointedControl({
          directory: catalogDirectory,
          namespace: bound.namespace,
          prefix: prior?.catalog ?? null,
          budget,
          signal,
        })
      } catch (error) {
        if (prior && isMissing(error))
          throw Object.assign(usageFailure('replayWindowUnknown'), { cause: error })
        throw error
      }
      if (!prior) {
        const candidate = catalog.pending
        if (!candidate || candidate.previous !== null || candidate.next.sequence !== 1 || !marker)
          throw usageFailure('replayWindowUnknown')
        const initialMarker = marker
        const now = options.now()
        time(now, 0)
        await catalog.publish(
          candidate,
          async (next, abort) => {
            await heads.write(
              {
                version: 1,
                kind: 'trajectory-head',
                namespace: bound.namespace,
                enrollmentId: initialMarker.enrollmentId,
                continuityId: bound.continuityId,
                bindingDigest: bound.bindingDigest,
                generation: 0,
                catalog: next,
                maxObservedAt: now,
                unpreparedCount: 0,
                intentId: null,
              },
              abort,
            )
          },
          signal,
        )
      }
      payload = await openTrajectoryPayload({ directory: payloadDirectory, budget, signal })
      if (prior) {
        const transition = await readTrajectoryTransition({
          directory: catalogDirectory,
          namespace: bound.namespace,
          outside: current().catalog,
          pending: catalog.pending,
          quota: budget.quota,
          signal,
        })
        if (transition)
          await finishTrajectoryRecovery({
            transition,
            catalog,
            heads,
            files: payload,
            owner,
            signal,
            now: options.now(),
          })
      }
    }
    const active = current()
    if (marker?.phase !== 'ready')
      await control.set(markerKey, {
        version: 1,
        enrollmentId: active.enrollmentId,
        continuityId: active.continuityId,
        bindingDigest: active.bindingDigest,
        phase: 'ready',
      })
    if (active.intentId) {
      const retained = await catalog.get(`m|${active.intentId}`)
      if (!retained || draft(retained).intentId !== active.intentId) throw usageFailure('replayWindowUnknown')
    }
    await verifyTrajectoryCatalog(catalog, active, signal)
  } catch (error) {
    lifetime.abort(error)
    await drain([error])
    throw error
  }
  const controlCatalog = catalog,
    files = payload
  let closed = false,
    closing: Promise<void> | undefined,
    failed = false,
    cleanupPending = false,
    revision = 0
  let tail = Promise.resolve()
  const owned = new Set<Promise<unknown>>()
  const fence = () => {
    signal.throwIfAborted()
    if (closed || failed || cleanupPending || files.blocked) throw usageFailure('trajectorySpoolUnavailable')
  }
  const own = <T>(work: () => Promise<T>): Promise<T> => {
    const pending = (async () => {
      fence()
      return work()
    })()
    owned.add(pending)
    return pending.finally(() => {
      owned.delete(pending)
    })
  }
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const pending = tail.then(() => {
      fence()
      return work()
    })
    tail = pending.then(
      () => {},
      () => {},
    )
    return pending
  }
  const publish = async (
    changes: Parameters<CheckpointedControl['prepare']>[0],
    delta: Partial<Pick<ReturnType<typeof current>, 'intentId' | 'unpreparedCount'>>,
    caller: AbortSignal,
  ) => {
    const expected = current()
    try {
      const candidate = await controlCatalog.prepare(changes, expected.catalog, caller)
      await controlCatalog.publish(
        candidate,
        async (next, abort) =>
          heads.write({ ...expected, ...delta, catalog: next, generation: expected.generation + 1 }, abort),
        caller,
      )
      revision++
    } catch (error) {
      failed = true
      throw error
    }
  }
  const observe = async (caller: AbortSignal, first?: string) => {
    const h = current(),
      now = options.now()
    time(now, h.maxObservedAt, first)
    if (now > h.maxObservedAt) {
      try {
        await heads.write({ ...h, generation: h.generation + 1, maxObservedAt: now }, caller)
        revision++
      } catch (error) {
        failed = true
        throw error
      }
    }
    caller.throwIfAborted()
    signal.throwIfAborted()
    return now
  }
  const byBatch = async (batchId: string) => {
    if (!hex(batchId)) throw usageFailure('trajectoryBatchUnavailable')
    const ref = await controlCatalog.get<{ intentId: string; manifestDigest: string }>(`b|${batchId}`)
    if (ref === null || ref === undefined) throw usageFailure('trajectoryBatchUnavailable')
    closedValue(ref, 'intentId,manifestDigest')
    const value = stored(await controlCatalog.get(`m|${ref.intentId}`))
    if (value.frame0.batchId !== batchId || valueDigest(value) !== ref.manifestDigest)
      throw usageFailure('replayWindowUnknown')
    return value
  }
  const summary = (batch: TrajectoryStored) => ({
    fromSeq: batch.frame0.fromSeq,
    toSeq: batch.frame0.toSeq,
    sourceDigest: batch.frame0.sourceDigest,
    sourceCount: batch.sourceCount,
    payloadBytes: batch.payloadBytes,
    payloadDigest: batch.frame0.payloadDigest,
    frameCount: batch.frameDigests.length,
    frameDigests: batch.frameDigests,
  })
  const queueRef = async (batch: TrajectoryStored) => {
    const ref = await controlCatalog.get<{
      intentId: string
      manifestDigest: string
      state: 'staged' | 'prepared'
    }>(qKey(batch))
    if (!ref) throw usageFailure('trajectoryBatchUnavailable')
    closedValue(ref, 'intentId,manifestDigest,state')
    if (
      ref.intentId !== batch.intentId ||
      ref.manifestDigest !== valueDigest(batch) ||
      !['staged', 'prepared'].includes(ref.state)
    )
      throw usageFailure('replayWindowUnknown')
    return ref
  }
  const retire = async (selection: TrajectoryStored | ReturnType<typeof draft>, caller: AbortSignal) => {
    const h = current()
    let changes: Parameters<CheckpointedControl['prepare']>[0],
      count = h.unpreparedCount,
      intent = h.intentId
    if (selection.kind === 'batch') {
      const ref = await queueRef(selection)
      count -= ref.state === 'staged' ? 1 : 0
      changes = [
        { key: `m|${selection.intentId}`, value: null },
        { key: `b|${selection.frame0.batchId}`, value: null },
        { key: qKey(selection), value: null },
      ]
    } else {
      if (intent !== selection.intentId) throw usageFailure('replayWindowUnknown')
      count--
      intent = null
      changes = [{ key: `m|${selection.intentId}`, value: null }]
    }
    if (count < 0) throw usageFailure('replayWindowUnknown')
    cleanupPending = true
    try {
      await publish(changes, { unpreparedCount: count, intentId: intent }, caller)
      await files.remove(selection.intentId)
      await owner.releasePin(selection, caller)
      caller.throwIfAborted()
      signal.throwIfAborted()
      cleanupPending = false
    } catch (error) {
      failed = true
      throw error
    }
  }
  return {
    stage(value, openBatch, caller) {
      return own(async () => {
        const chosen = admission(value),
          joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        await owner.verifyStage(chosen, joined)
        joined.throwIfAborted()
        return serial(async () => {
          const digest = valueDigest(chosen.grant),
            key = qPrefix(digest) + String(chosen.fromSeq).padStart(16, '0')
          const existing = await controlCatalog.next<{ intentId: string; manifestDigest: string }>(
            qPrefix(digest),
            key,
          )
          if (existing?.[0].startsWith(`${key}|`)) {
            const prior = stored(await controlCatalog.get(`m|${existing[1].intentId}`))
            if (
              valueDigest(prior) !== existing[1].manifestDigest ||
              prior.policyContextDigest !== chosen.policyContextDigest ||
              prior.sessionId !== chosen.sessionId ||
              prior.frame0.fromSeq !== chosen.fromSeq ||
              prior.frame0.toSeq > chosen.target.seq
            )
              throw usageFailure('trajectorySelectionConflict')
            await observe(joined, prior.frame0.firstPreparedAt)
            await owner.verifyStored(prior, joined)
            joined.throwIfAborted()
            if (!files.present(prior.intentId))
              await files.write(
                prior.intentId,
                chosen.fromSeq,
                chosen.target,
                openBatch,
                joined,
                summary(prior),
              )
            return prior
          }
          let retained: ReturnType<typeof draft>
          const active = current()
          if (active.intentId) {
            retained = draft(await controlCatalog.get(`m|${active.intentId}`))
            const {
              version: _v,
              kind: _k,
              intentId: _i,
              grantDigest: _g,
              firstPreparedAt: _t,
              ...original
            } = retained
            if (!same(original, chosen)) throw usageFailure('trajectorySelectionConflict')
            await observe(joined, retained.firstPreparedAt)
          } else {
            const now = options.now()
            time(now, active.maxObservedAt)
            retained = draft({
              ...chosen,
              version: 1,
              kind: 'draft',
              intentId: randomUUID(),
              grantDigest: digest,
              firstPreparedAt: new Date(now).toISOString(),
            })
            const release = reserveTrajectoryDraft({
              draft: retained,
              head: active,
              account: budget.account(catalogDirectory),
            })
            try {
              try {
                await heads.write(
                  {
                    ...active,
                    generation: active.generation + 1,
                    maxObservedAt: Math.max(now, active.maxObservedAt),
                    unpreparedCount: active.unpreparedCount + 1,
                    intentId: retained.intentId,
                  },
                  joined,
                )
                revision++
              } finally {
                release()
              }
              joined.throwIfAborted()
              await publish([{ key: `m|${retained.intentId}`, value: retained }], {}, joined)
            } catch (error) {
              failed = true
              throw error
            }
          }
          const body = await files.write(
            retained.intentId,
            retained.fromSeq,
            retained.target,
            openBatch,
            joined,
          )
          const frame = createIngestManifest({
            version: 'agh-observer-ingest/1',
            channel: 'trajectory',
            destinationId: retained.grant.destinationId,
            streamId: retained.grant.streamId,
            epoch: retained.grant.epoch,
            rulesDigest: retained.grant.rulesDigest,
            firstPreparedAt: retained.firstPreparedAt,
            fromSeq: body.fromSeq,
            toSeq: body.toSeq,
            sourceDigest: body.sourceDigest,
            payloadDigest: body.payloadDigest,
            frameIndex: 0,
            frameCount: body.frameCount,
            frameDigest: body.frameDigests[0] as string,
          })
          const result = stored({
            version: 1,
            kind: 'batch',
            intentId: retained.intentId,
            sessionId: retained.sessionId,
            grant: retained.grant,
            grantDigest: retained.grantDigest,
            frame0: frame,
            policyContextDigest: retained.policyContextDigest,
            retentionReason: retained.retentionReason,
            sourceCount: body.sourceCount,
            payloadBytes: body.payloadBytes,
            frameDigests: body.frameDigests,
          })
          await owner.verifyStored(result, joined)
          joined.throwIfAborted()
          const manifestDigest = valueDigest(result),
            ref = { intentId: result.intentId, manifestDigest }
          await publish(
            [
              { key: `m|${result.intentId}`, value: result },
              { key: `b|${result.frame0.batchId}`, value: ref },
              { key: qKey(result), value: { ...ref, state: 'staged' } },
            ],
            { intentId: null },
            joined,
          )
          return result
        })
      })
    },
    find(chosen, cursor, limit, caller) {
      return own(async () => {
        const joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        return trajectorySeekPage({
          grant: chosen,
          cursor,
          limit,
          signal: joined,
          owner,
          capture: () => serial(async () => ({ head: current(), revision })),
          lookup: (at, position, max) =>
            serial(async () => {
              if (at.revision !== revision || !same(at.head, current())) return undefined
              const digest = valueDigest(grant(chosen)),
                prefix = qPrefix(digest)
              let after =
                position.kind === 'before'
                  ? prefix + String(position.fromSeq).padStart(16, '0')
                  : position.qKey
              let last = position.kind === 'after' ? position.qKey : undefined
              const items: Array<{ intentId: string; manifestDigest: string; state: 'staged' | 'prepared' }> =
                []
              while (items.length < max) {
                joined.throwIfAborted()
                const next = await controlCatalog.next<{
                  intentId: string
                  manifestDigest: string
                  state: 'staged' | 'prepared'
                }>(prefix, after)
                if (!next) break
                const batch = stored(await controlCatalog.get(`m|${next[1].intentId}`)),
                  ref = await queueRef(batch)
                if (qKey(batch) !== next[0] || batch.grantDigest !== digest)
                  throw usageFailure('replayWindowUnknown')
                items.push(ref)
                after = next[0]
                last = after
              }
              const nextCursor = last
                ? jcs(
                    {
                      version: 1,
                      namespace: at.head.namespace,
                      catalogId: at.head.catalog.id,
                      grantDigest: digest,
                      after: last,
                    },
                    1024,
                  )
                : undefined
              return snapshot({ items, ...(nextCursor ? { cursor: nextCursor } : {}) }, 65536)
            }),
        })
      })
    },
    retained(after, limit, caller) {
      return own(async () => {
        const joined = AbortSignal.any([signal, caller])
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 64 ||
          (after !== undefined && !/^m\|[0-9a-f-]{36}$/.test(after))
        )
          throw usageFailure('trajectoryPageInvalid')
        return serial(async () => {
          const items: { sessionId: string; grant: ReturnType<typeof grant> }[] = []
          let last = after
          while (items.length < limit) {
            joined.throwIfAborted()
            const next = await controlCatalog.next<{ kind?: unknown }>('m|', last)
            if (!next) return { items }
            last = next[0]
            const selection = next[1].kind === 'draft' ? draft(next[1]) : stored(next[1])
            items.push({ sessionId: selection.sessionId, grant: selection.grant })
          }
          return { items, ...(last ? { cursor: last } : {}) }
        })
      })
    },
    readManifest(batchId, caller) {
      return own(async () => {
        const joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        return serial(async () => {
          joined.throwIfAborted()
          const batch = await byBatch(batchId)
          joined.throwIfAborted()
          return batch
        })
      })
    },
    readFrame(batchId, index, caller) {
      return own(async () => {
        const joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        const batch = await serial(() => byBatch(batchId))
        await owner.verifyStored(batch, joined)
        return serial(async () => {
          await observe(joined, batch.frame0.firstPreparedAt)
          const currentBatch = await byBatch(batchId)
          if (!same(currentBatch, batch)) throw usageFailure('trajectorySelectionConflict')
          return files.read(batch.intentId, summary(batch), index)
        })
      })
    },
    markPrepared(value, proof, caller) {
      return own(async () => {
        const batch = stored(value),
          joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        await owner.verifyPrepared(batch, proof, joined)
        return serial(async () => {
          if (!same(await byBatch(batch.frame0.batchId), batch))
            throw usageFailure('trajectorySelectionConflict')
          await observe(joined, batch.frame0.firstPreparedAt)
          const ref = await queueRef(batch)
          if (ref.state === 'prepared') return
          if (current().unpreparedCount < 1) throw usageFailure('replayWindowUnknown')
          await publish(
            [{ key: qKey(batch), value: { ...ref, state: 'prepared' } }],
            { unpreparedCount: current().unpreparedCount - 1 },
            joined,
          )
        })
      })
    },
    reclaim(value, proof, caller) {
      return own(async () => {
        const batch = stored(value),
          joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        await owner.verifyReceipt(batch, proof, joined)
        return serial(async () => {
          if (!same(await byBatch(batch.frame0.batchId), batch))
            throw usageFailure('trajectorySelectionConflict')
          await observe(joined)
          await retire(batch, joined)
        })
      })
    },
    abandon(value, proof, caller) {
      return own(async () => {
        const chosen = grant(value),
          joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        await owner.verifyAbandonment(chosen, proof, joined)
        return serial(async () => {
          await observe(joined)
          const active = current()
          if (active.intentId) {
            const retained = draft(await controlCatalog.get(`m|${active.intentId}`))
            if (same(retained.grant, chosen)) await retire(retained, joined)
          }
          const prefix = qPrefix(valueDigest(chosen))
          let cursor: string | undefined
          for (;;) {
            joined.throwIfAborted()
            const next = await controlCatalog.next<{ intentId: string; manifestDigest: string }>(
              prefix,
              cursor,
            )
            if (!next) break
            cursor = next[0]
            const batch = stored(await controlCatalog.get(`m|${next[1].intentId}`))
            if (
              !same(batch.grant, chosen) ||
              valueDigest(batch) !== next[1].manifestDigest ||
              qKey(batch) !== cursor
            )
              throw usageFailure('replayWindowUnknown')
            await retire(batch, joined)
          }
        })
      })
    },
    recover(caller) {
      return own(async () => {
        const joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        return serial(async () => {
          joined.throwIfAborted()
          const h = current()
          const state = {
            head: h,
            ...(h.intentId ? { draft: draft(await controlCatalog.get(`m|${h.intentId}`)) } : {}),
          }
          joined.throwIfAborted()
          return state
        })
      })
    },
    close() {
      if (!closing) {
        closed = true
        lifetime.abort(Error('trajectorySpoolClosed'))
        closing = (async () => {
          await Promise.allSettled([...owned])
          await tail
          await drain()
        })()
      }
      return closing
    },
  }
}
