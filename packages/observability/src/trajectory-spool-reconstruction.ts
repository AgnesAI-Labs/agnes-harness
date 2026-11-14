import { createHash } from 'node:crypto'
import type {
  RebuildCursor,
  TrajectoryEnrollment,
  TrajectoryHead,
  TrajectorySpoolOptions,
  TrajectoryStored,
} from './trajectory-spool-contract.js'
import type { trajectoryHeadOwner } from './trajectory-spool-head.js'
import { openTrajectoryPayload } from './trajectory-spool-payload.js'
import {
  catalogAbsent,
  reconstructionHeader,
  reconstructionNames,
} from './trajectory-spool-reconstruction-catalog.js'
import {
  rebuildPage,
  reconstructionIntent,
  reconstructionUnknown,
} from './trajectory-spool-reconstruction-values.js'
import { verifyTrajectoryCatalog } from './trajectory-spool-recover-operation.js'
import { readTrajectoryTransition } from './trajectory-spool-recovery.js'
import { closed, qKey, same, stored, time, valueDigest } from './trajectory-spool-values.js'
import type { CheckpointedControl } from './usage-checkpoint-contract.js'
import { openCheckpointedControl, type openUsageControl } from './usage-control.js'
import { usageFailure } from './usage-journal.js'

export async function reconstructTrajectory(input: {
  options: TrajectorySpoolOptions
  head: TrajectoryHead
  marker: TrajectoryEnrollment | undefined
  markerKey: string
  control: Awaited<ReturnType<typeof openUsageControl>>
  heads: Awaited<ReturnType<typeof trajectoryHeadOwner>>
  catalogDirectory: string
  payloadDirectory: string
  signal: AbortSignal
}): Promise<
  { catalog: CheckpointedControl; files: Awaited<ReturnType<typeof openTrajectoryPayload>> } | undefined
> {
  const { options, head, heads, control, markerKey, catalogDirectory, payloadDirectory, signal } = input
  const absent = await catalogAbsent(catalogDirectory, signal)
  let header: Awaited<ReturnType<typeof reconstructionHeader>>
  try {
    if (input.marker?.phase === 'intent') {
      await reconstructionNames(catalogDirectory, signal)
      header = await reconstructionHeader({
        directory: catalogDirectory,
        namespace: head.namespace,
        outside: head.catalog,
        quota: options.budget.quota,
        signal,
      })
    }
  } catch (error) {
    options.budget.account(catalogDirectory).quarantine()
    throw error
  }
  const resuming = input.marker?.phase === 'intent' && (head.generation > 0 || header !== undefined)
  if (!absent && !resuming) return undefined
  if (head.unpreparedCount !== 0 || head.intentId !== null) reconstructionUnknown()
  const gate = await options.owner.beginReconstruction(
    { head, mode: absent ? 'replace-absent' : 'resume-intent' },
    signal,
  )
  // Ownership is installed before any further await, including handle validation.
  let catalog: CheckpointedControl | undefined,
    files: Awaited<ReturnType<typeof openTrajectoryPayload>> | undefined
  let failure: unknown,
    failed = false,
    readyAttempted = false,
    gateCloseUnknown = false
  let originalClose: (() => Promise<void>) | undefined
  const intent: TrajectoryEnrollment = {
    version: 1,
    enrollmentId: head.enrollmentId,
    continuityId: head.continuityId,
    bindingDigest: head.bindingDigest,
    phase: 'intent',
  }
  const fail = (error: unknown) => {
    failure = failed ? new AggregateError([failure, error], 'trajectoryReconstructionUnavailable') : error
    failed = true
  }
  const repair = async () => {
    const actual = await control.get(markerKey)
    if (!same(actual, intent)) {
      if (!same(actual, { ...intent, phase: 'ready' })) reconstructionUnknown()
      await control.set(markerKey, intent)
    }
    if (!same(await control.get(markerKey), intent)) reconstructionUnknown()
  }
  try {
    if (typeof gate?.close === 'function') originalClose = gate.close.bind(gate)
    for (const key of [
      'assertCurrent',
      'reconstructionPage',
      'verifyReconstructionPrepared',
      'openReconstructionBatch',
      'finishReconstruction',
      'close',
    ] as const)
      if (typeof gate?.[key] !== 'function') throw usageFailure('trajectoryOwnerUnavailable')
    if (!(gate.signal instanceof AbortSignal)) throw usageFailure('trajectoryOwnerUnavailable')
    const joined = AbortSignal.any([signal, gate.signal])
    const fence = () => {
      joined.throwIfAborted()
      gate.assertCurrent()
    }
    fence()
    time(options.now(), head.maxObservedAt)
    await control.set(markerKey, intent)
    fence()
    catalog = await openCheckpointedControl({
      directory: catalogDirectory,
      namespace: head.namespace,
      prefix: absent || header ? null : head.catalog,
      budget: options.budget,
      signal: joined,
    })
    fence()
    const ledger = catalog
    const publish = async (candidate: NonNullable<CheckpointedControl['pending']>) => {
      fence()
      const previous = heads.current
      if (previous?.unpreparedCount !== 0 || previous.intentId !== null) reconstructionUnknown()
      await ledger.publish(
        candidate,
        async (next, abort) => {
          fence()
          await heads.write({ ...previous, catalog: next, generation: previous.generation + 1 }, abort)
        },
        joined,
      )
      fence()
    }
    if (catalog.pending?.previous === null) await publish(catalog.pending)
    files = await openTrajectoryPayload({
      directory: payloadDirectory,
      budget: options.budget,
      signal: joined,
    })
    const payload = files
    const current = () => {
      const h = heads.current
      if (!h) reconstructionUnknown()
      return h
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
    const verifyBytes = async (batch: TrajectoryStored) => {
      const hash = createHash('sha256')
      let yielded = performance.now()
      for (let index = 0; index < batch.frameDigests.length; index++) {
        fence()
        hash.update(await payload.read(batch.intentId, summary(batch), index))
        if (performance.now() - yielded >= 5) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          yielded = performance.now()
        }
      }
      if (hash.digest('hex') !== batch.frame0.payloadDigest) reconstructionUnknown()
      fence()
    }
    if (catalog.pending) {
      const transition = await readTrajectoryTransition({
        directory: catalogDirectory,
        namespace: head.namespace,
        outside: current().catalog,
        pending: catalog.pending,
        quota: options.budget.quota,
        signal: joined,
      })
      if (transition?.changes.length !== 3) reconstructionUnknown()
      const manifest = transition.changes.find((change) => change.key.startsWith('m|'))
      const batch = stored(manifest?.value),
        ref = { intentId: batch.intentId, manifestDigest: valueDigest(batch) }
      const expected = new Map<string, unknown>([
        [`m|${batch.intentId}`, batch],
        [`b|${batch.frame0.batchId}`, ref],
        [qKey(batch), { ...ref, state: 'prepared' }],
      ])
      if (
        batch.intentId !== reconstructionIntent(current().catalog.id, batch.frame0.batchId) ||
        batch.grant.continuityId !== head.continuityId ||
        transition.changes.some(
          (change) =>
            !expected.has(change.key) ||
            !same(change.value, expected.get(change.key)) ||
            transition.prior.get(change.key) !== undefined,
        )
      )
        reconstructionUnknown()
      time(options.now(), head.maxObservedAt, batch.frame0.firstPreparedAt)
      if (Date.parse(batch.frame0.firstPreparedAt) > head.maxObservedAt) reconstructionUnknown()
      // Known, already-projected candidate: existing original-source/context/witness ports reprove it;
      // no new target or historical source walk is inferred from stored metadata.
      await options.owner.verifyStored(batch, joined)
      fence()
      await options.owner.verifyPrepared(batch, undefined, joined)
      fence()
      await verifyBytes(batch)
      const candidate = catalog.pending
      if (!candidate) reconstructionUnknown()
      await publish(candidate)
    }
    let cursor: RebuildCursor | undefined
    for (;;) {
      fence()
      const page = rebuildPage(
        await gate.reconstructionPage({ head: current(), ...(cursor ? { cursor } : {}) }, joined),
        current(),
        cursor,
      )
      fence()
      const item = page.items[0]
      if (item) {
        time(options.now(), head.maxObservedAt, item.frame0.firstPreparedAt)
        await gate.verifyReconstructionPrepared(item, joined)
        fence()
        const id = reconstructionIntent(current().catalog.id, item.frame0.batchId)
        const reference = await catalog.get<{ intentId: string; manifestDigest: string }>(
          `b|${item.frame0.batchId}`,
        )
        let batch: TrajectoryStored
        if (reference !== null && reference !== undefined) {
          closed(reference, 'intentId,manifestDigest')
          batch = stored(await catalog.get(`m|${reference.intentId}`))
          if (
            batch.intentId !== id ||
            reference.manifestDigest !== valueDigest(batch) ||
            !same(batch.frame0, item.frame0) ||
            !same(batch.grant, item.grant) ||
            batch.sessionId !== item.sessionId ||
            batch.policyContextDigest !== item.policyContextDigest ||
            batch.retentionReason !== item.retentionReason ||
            !same(await catalog.get(qKey(batch)), { ...reference, state: 'prepared' })
          )
            reconstructionUnknown()
          if (!files.present(id))
            await files.write(
              id,
              item.frame0.fromSeq,
              item.target,
              (s) => gate.openReconstructionBatch(item, s),
              joined,
              summary(batch),
            )
          await verifyBytes(batch)
        } else {
          if (await catalog.get(`m|${id}`)) reconstructionUnknown()
          const body = await files.write(
            id,
            item.frame0.fromSeq,
            item.target,
            (s) => gate.openReconstructionBatch(item, s),
            joined,
          )
          fence()
          if (
            body.toSeq !== item.frame0.toSeq ||
            body.fromSeq !== item.frame0.fromSeq ||
            body.sourceDigest !== item.frame0.sourceDigest ||
            body.payloadDigest !== item.frame0.payloadDigest ||
            body.frameCount !== item.frame0.frameCount ||
            body.frameDigests[0] !== item.frame0.frameDigest
          )
            reconstructionUnknown()
          batch = stored({
            version: 1,
            kind: 'batch',
            intentId: id,
            sessionId: item.sessionId,
            grant: item.grant,
            grantDigest: valueDigest(item.grant),
            frame0: item.frame0,
            policyContextDigest: item.policyContextDigest,
            retentionReason: item.retentionReason,
            sourceCount: body.sourceCount,
            payloadBytes: body.payloadBytes,
            frameDigests: body.frameDigests,
          })
          const ref = { intentId: id, manifestDigest: valueDigest(batch) }
          if (await catalog.get(qKey(batch))) reconstructionUnknown()
          const candidate = await catalog.prepare(
            [
              { key: `m|${id}`, value: batch },
              { key: `b|${batch.frame0.batchId}`, value: ref },
              { key: qKey(batch), value: { ...ref, state: 'prepared' } },
            ],
            current().catalog,
            joined,
          )
          await publish(candidate)
        }
        cursor = page.cursor
      }
      if (page.complete) break
    }
    await verifyTrajectoryCatalog(catalog, current(), joined)
    fence()
    await gate.finishReconstruction(current(), joined)
    fence()
    readyAttempted = true
    await control.set(markerKey, { ...intent, phase: 'ready' })
    fence()
    if (!same(await control.get(markerKey), { ...intent, phase: 'ready' })) reconstructionUnknown()
  } catch (error) {
    fail(error)
  } finally {
    if (failed && readyAttempted) {
      try {
        await repair()
      } catch (error) {
        options.budget.account(input.catalogDirectory).quarantine()
        fail(error)
      }
    }
    if (failed) {
      try {
        await files?.close()
      } catch (error) {
        fail(error)
      }
      try {
        await catalog?.close()
      } catch (error) {
        fail(error)
      }
    }
    try {
      if (originalClose) await originalClose()
      else {
        gateCloseUnknown = true
        fail(usageFailure('trajectoryOwnerUnavailable'))
      }
    } catch (error) {
      gateCloseUnknown = true
      fail(error)
    }
    // Cancellation may arrive while ORIGINAL close is held. It never supplies a ready result.
    if (!failed) {
      try {
        signal.throwIfAborted()
        gate.signal.throwIfAborted()
        gate.assertCurrent()
      } catch (error) {
        fail(error)
      }
    }
    if (failed) {
      if (readyAttempted) {
        try {
          await repair()
        } catch (error) {
          options.budget.account(input.catalogDirectory).quarantine()
          fail(error)
        }
      }
      try {
        await files?.close()
      } catch (error) {
        fail(error)
      }
      try {
        await catalog?.close()
      } catch (error) {
        fail(error)
      }
    }
  }
  // Keep only the original negative-marker repair admissible before quarantining unknown gate cleanup.
  if (gateCloseUnknown) options.budget.account(catalogDirectory).quarantine()
  if (failed) throw failure
  if (!catalog || !files) reconstructionUnknown()
  return { catalog, files }
}
