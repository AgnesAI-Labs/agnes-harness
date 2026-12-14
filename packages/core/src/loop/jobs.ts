import { CoreError } from '@agnes/core-common/types'
import { withTimeout } from '@agnes/core-effects/effects/wrap'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { LoopContext, LoopJobStatus } from '@agnes/extension-api'
import { numberReceiptRefs } from '../execution/turn/context-receipt.js'
import {
  deferredReceipt,
  deferredResultProvenance,
  judgeDeferred,
  pollOwnedJob,
} from '../execution/turn/deferred.js'
import type { SessionImpl } from '../step/session.js'
import type { LoopInvocations } from './invocations.js'

const RECEIPT = 'x/core/loop-job-result'

/** Joins one tool-owned job, independent of the default deferred phase and scheduler. */
export function loopJobs(
  s: SessionImpl,
  invocations: LoopInvocations,
  settle: (signal: AbortSignal) => Promise<void>,
): LoopContext['jobs'] {
  const active = new Set<string>()
  async function binding(id: string) {
    const toolUseId = await invocations.toolUseId(id)
    const markers = await scanAll((q) => s.d.log.scan(q), {
      type: 'x/core/deferred-job',
      lane: s.lane,
      fromSeq: (s.d.log.parent?.boundarySeq ?? 0) + 1,
      toSeq: s.lastSeq,
    })
    const marker = markers.find((event) => (event.data as { toolUseId: string }).toolUseId === toolUseId)
    const data = marker?.data as { jobId: string; toolUseId: string } | undefined
    if (!marker || !data || marker.origin !== 'system' || marker.trust !== 'trusted')
      throw new CoreError('E_RELATION', 'Invocation has no owned deferred job')
    const pending = {
      ...data,
      ...(marker.sourceEventSeqs?.[0] ? { callSeq: marker.sourceEventSeqs[0] } : {}),
    }
    return { ...pending, provenance: await deferredResultProvenance(s, pending) }
  }
  async function receipt(
    id: string,
    pending: Awaited<ReturnType<typeof binding>>,
  ): Promise<LoopJobStatus | undefined> {
    const saved = (
      await scanAll((q) => s.d.log.scan(q), {
        type: RECEIPT,
        lane: s.lane,
        fromSeq: (s.d.log.parent?.boundarySeq ?? 0) + 1,
        toSeq: s.lastSeq,
      })
    )
      .reverse()
      .find(
        (row) =>
          row.origin === 'system' &&
          row.trust === 'trusted' &&
          (row.data as { invocationId: string }).invocationId === id &&
          (row.data as { jobId: string }).jobId === pending.jobId,
      )
    if (!saved) return
    if (!pending.provenance.observed)
      return {
        jobId: pending.jobId,
        status: 'failed',
        result: { isError: true, content: [{ type: 'text', text: 'unverified deferred job submission' }] },
      }
    return structuredClone(saved.data) as unknown as LoopJobStatus
  }
  async function status(id: string): Promise<LoopJobStatus> {
    const pending = await binding(id)
    const saved = await receipt(id, pending)
    if (saved) return saved
    const job = await pollOwnedJob(s, pending.jobId, pending.provenance)
    return { jobId: pending.jobId, status: job.status }
  }
  return {
    status,
    async join(id, signal) {
      const done = s.beginLoopOperation()
      if (active.has(id)) {
        done()
        throw new CoreError('E_LANE_BUSY', 'Job join is active')
      }
      active.add(id)
      try {
        signal = AbortSignal.any([signal, s.ac.signal])
        for (;;) {
          signal.throwIfAborted()
          const pending = await binding(id)
          const saved = await receipt(id, pending)
          if (saved?.result) return saved.result
          const job = await withTimeout(
            pollOwnedJob(s, pending.jobId, pending.provenance),
            5000,
            'loop job poll',
            signal,
            s.d.timers,
            new CoreError('E_JOB_POLL_TIMEOUT', 'Job poll timed out; retry join', {
              jobId: pending.jobId,
              retryable: true,
            }),
          )
          signal.throwIfAborted()
          if (job.status === 'queued' || job.status === 'running') {
            await new Promise<void>((resolve) => {
              const timers = s.d.timers ?? {
                setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
                clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
              }
              let timer: unknown
              const finish = () => {
                timers.clearTimeout(timer)
                signal.removeEventListener('abort', finish)
                resolve()
              }
              signal.addEventListener('abort', finish, { once: true })
              timer = timers.setTimeout(finish, s.preset.deferred.pollMs)
              if (signal.aborted) finish()
            })
            continue
          }
          const judged = await judgeDeferred(s, job, pending.provenance, signal)
          const result = await s.locked(async () => {
            signal.throwIfAborted()
            const saved = await receipt(id, pending)
            signal.throwIfAborted()
            if (saved?.result) return saved.result
            const final = await deferredReceipt(s, pending, job, pending.provenance, judged)
            final.rows.push(
              s.ev(
                RECEIPT,
                {
                  invocationId: id,
                  jobId: job.jobId,
                  status: final.result.isError && job.status === 'done' ? 'failed' : job.status,
                  result: final.result,
                },
                { ignorable: true },
              ),
            )
            numberReceiptRefs(s, final.rows)
            signal.throwIfAborted()
            await s.d.log.append(final.rows, { ...final.options, reminderSignal: signal })
            final.committed()
            return final.result
          })
          await settle(signal)
          return result
        }
      } finally {
        active.delete(id)
        done()
      }
    },
  }
}
