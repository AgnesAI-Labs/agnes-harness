import { AsyncLocalStorage } from 'node:async_hooks'
import type { ObserverAssemblyOptions, ObserverCanonicalExportPage } from '@agnes/host'
import { type EventEnvelope, inspectJsonData, jcs, sha256Hex, validateAgainst } from '@agnes/protocol'
import { TurnEnd } from '@agnes/protocol/gen/session-v1'
import { type createWorkerOtlpContexts, otlpScopeDead } from './observer-otlp-context.js'

export type OtlpPageJob = {
  jobId: string
  scopeId: string
  sourceCut: number
  sourceSeq: number
  projectionGeneration: string
  changeDigest: string
  completion?: 'turn-end' | 'revision'
  sourceProof: { throughSeq: number; integrityDigest: string }
}
type Request = OtlpPageJob & { ordinal: number; cursor?: string; limit: number }
type Active = {
  id: string
  live: boolean
  jobs: Map<
    number,
    { job: OtlpPageJob; ordinal: number; cursor?: string | undefined; busy: boolean; done: boolean }
  >
}
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1
function denied(): never {
  throw Error('observerOtlpPageRefused')
}
function snapshot(raw: unknown): OtlpPageJob[] {
  const data = inspectJsonData(raw, 16 * 1024)
  if (!data.ok || !Array.isArray(data.value) || data.value.length > 64) denied()
  const jobs = data.value as OtlpPageJob[]
  const cuts = new Set<number>()
  let previousSourceSeq = 0
  for (const job of jobs) {
    if (
      !job ||
      Object.keys(job).sort().join() !==
        (job.completion === undefined
          ? 'changeDigest,jobId,projectionGeneration,scopeId,sourceCut,sourceProof,sourceSeq'
          : 'changeDigest,completion,jobId,projectionGeneration,scopeId,sourceCut,sourceProof,sourceSeq') ||
      ![job.changeDigest, job.jobId, job.scopeId].every(hash) ||
      !integer(job.sourceCut) ||
      !integer(job.sourceSeq) ||
      job.sourceSeq < job.sourceCut ||
      job.sourceSeq <= previousSourceSeq ||
      (job.completion !== undefined && !['turn-end', 'revision'].includes(job.completion)) ||
      cuts.has(job.sourceSeq) ||
      typeof job.projectionGeneration !== 'string' ||
      !job.projectionGeneration ||
      job.projectionGeneration.length > 128 ||
      !job.sourceProof ||
      Object.keys(job.sourceProof).sort().join() !== 'integrityDigest,throughSeq' ||
      !integer(job.sourceProof.throughSeq) ||
      job.sourceProof.throughSeq < job.sourceSeq ||
      !hash(job.sourceProof.integrityDigest)
    )
      denied()
    cuts.add(job.sourceSeq)
    previousSourceSeq = job.sourceSeq
  }
  return structuredClone(jobs)
}
/** This preview is not authority: the owning raw source validated the completion marker first. */
function terminalPreview(event: Readonly<EventEnvelope> | undefined) {
  if (event?.type !== 'turn/end' || event.origin !== 'system' || event.trust !== 'trusted') return false
  const data = event.data as { reason?: unknown; memoryContentOmitted?: unknown }
  if (!data || typeof data !== 'object' || data.reason === 'parked') return false
  if (validateAgainst(TurnEnd, data).ok) return true
  return (
    Object.keys(data).sort().join() === 'memoryContentOmitted,reason' &&
    data.memoryContentOmitted === true &&
    typeof data.reason === 'string' &&
    ['completed', 'aborted', 'error', 'blocked', 'budget', 'max_steps', 'interrupted'].includes(data.reason)
  )
}
/** Only an authenticated ORIGINAL backend delivery installs this ephemeral execution context. */
export function createWorkerOtlpPages(
  contexts: ReturnType<typeof createWorkerOtlpContexts>,
  read: (id: string, input: Request, signal: AbortSignal) => Promise<unknown>,
) {
  const execution = new AsyncLocalStorage<Active>()
  const page: NonNullable<ObserverAssemblyOptions['canonicalExport']> = async (id, input, signal) => {
    const active = execution.getStore(),
      state = active?.jobs.get(input.sourceCut)
    if (
      !active?.live ||
      active.id !== id ||
      !state ||
      state.done ||
      state.busy ||
      input.cursor !== state.cursor ||
      input.limit !== 64
    )
      return
    const descriptor = contexts.descriptor(state.job.scopeId, id),
      context = contexts.context(state.job.scopeId, id)
    if (!descriptor || !context || descriptor.projectionGeneration !== state.job.projectionGeneration) return
    state.busy = true
    try {
      signal.throwIfAborted()
      const raw = await read(
        id,
        {
          ...state.job,
          ordinal: state.ordinal,
          limit: 64,
          ...(input.cursor ? { cursor: input.cursor } : {}),
        },
        signal,
      )
      const checked = inspectJsonData(raw, 1024 * 1024)
      if (!checked.ok || !checked.value || typeof checked.value !== 'object') denied()
      const result = checked.value as unknown as Omit<ObserverCanonicalExportPage, 'context'>
      if (
        Object.keys(result).some(
          (key) =>
            ![
              'cut',
              'sourceSeq',
              'projectionGeneration',
              'sourceProof',
              'destinationId',
              'toolProof',
              'page',
              'revision',
              'completion',
            ].includes(key),
        ) ||
        !result.cut ||
        Object.keys(result.cut).sort().join() !== 'rulesDigest,sourceCut,streamId,turnId,turnStartSeq' ||
        result.cut.sourceCut !== state.job.sourceCut ||
        result.sourceSeq !== state.job.sourceSeq ||
        !integer(result.cut.turnStartSeq) ||
        result.cut.turnStartSeq > input.sourceCut ||
        !hash(result.cut.turnId) ||
        result.cut.turnId !== descriptor.logicalTurnId ||
        result.cut.turnId !== sha256Hex(jcs([result.cut.streamId, result.cut.turnStartSeq])) ||
        result.cut.streamId !== descriptor.grant.streamId ||
        result.cut.rulesDigest !== descriptor.grant.rulesDigest ||
        result.projectionGeneration !== state.job.projectionGeneration ||
        result.destinationId !== descriptor.grant.destinationId ||
        jcs(result.sourceProof) !== jcs(state.job.sourceProof) ||
        result.completion !== state.job.completion ||
        !Array.isArray(result.page?.entries) ||
        result.page.entries.length > 64 ||
        Object.keys(result.page).some((key) => key !== 'entries' && key !== 'cursor') ||
        (result.page.cursor !== undefined &&
          (typeof result.page.cursor !== 'string' ||
            result.page.cursor.length > 4096 ||
            result.page.cursor === input.cursor)) ||
        (result.completion === 'revision') !== (result.revision !== undefined) ||
        (result.revision &&
          (Object.keys(result.revision).sort().join() !== 'changeDigest,mode,sourceSeq' ||
            result.revision.sourceSeq !== state.job.sourceSeq ||
            result.revision.changeDigest !== state.job.changeDigest ||
            result.revision.mode !== 'replacement')) ||
        !active.live ||
        contexts.context(state.job.scopeId, id)?.scope !== context.scope
      )
        denied()
      signal.throwIfAborted()
      state.ordinal++
      state.cursor = result.page.cursor
      state.done = !result.page.cursor
      return { ...structuredClone(result), context }
    } finally {
      state.busy = false
    }
  }
  return {
    page,
    admission(id: string, seqs: readonly number[]) {
      const active = execution.getStore()
      if (
        !active?.live ||
        active.id !== id ||
        seqs.length !== active.jobs.size ||
        seqs.some((seq) => !active.jobs.has(seq))
      )
        denied()
      return [...active.jobs.values()].map((value) => value.job.jobId)
    },
    run<T>(
      id: string,
      raw: unknown,
      work: () => Promise<T>,
      events?: readonly Readonly<EventEnvelope>[],
    ): Promise<T> {
      try {
        const jobs = snapshot(raw)
        for (const job of jobs)
          if (job.completion === 'turn-end') {
            const event = events?.find((event) => event.seq === job.sourceSeq)
            if (!terminalPreview(event)) denied()
          }
        // N-2: every job's scope is fenced and the closed verdict returned (`failed`), or none is.
        const dead = (failed: boolean) =>
          jobs.length > 0 && jobs.map((job) => contexts.refuse(job.scopeId, id, failed)).every(Boolean)
        // A scope that serves no further page (its Host guard died, for example) is refused before the Host runs.
        if (jobs.some((job) => contexts.refuse(job.scopeId, id))) {
          if (dead(true)) throw otlpScopeDead()
          denied()
        }
        const executionToken = {}
        let settle!: () => void
        const settled = new Promise<void>((resolve) => {
          settle = resolve
        })
        try {
          for (const job of jobs) contexts.retainJob(job.scopeId, id, job.jobId, job, executionToken, settled)
        } catch (error) {
          settle()
          throw error
        }
        const active: Active = {
          id,
          live: true,
          jobs: new Map(jobs.map((job) => [job.sourceSeq, { job, ordinal: 0, busy: false, done: false }])),
        }
        return execution.run(active, async () => {
          try {
            const outcome = await work().then(
              (value) => ({ value }),
              () => undefined,
            )
            const states = [...active.jobs.values()]
            active.live = false
            // An execution that ended without every page leaves its scopes unable to serve another:
            // they are fenced, and the Host's own failure text never crosses the link.
            if (!outcome || states.some((state) => !state.done || state.busy)) {
              if (!states.some((state) => state.busy) && dead(true)) throw otlpScopeDead()
              denied()
            }
            for (const job of jobs) contexts.completeJob(job.scopeId, id, job.jobId, executionToken)
            return outcome.value
          } finally {
            active.live = false
            settle()
          }
        })
      } catch (error) {
        return Promise.reject(error)
      }
    },
  }
}
