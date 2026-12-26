import type { SessionJob } from '@agnes/protocol'
import type { CallOptions, InitializeInfo } from './client-types.js'
import { ProtocolViolation, TransportClosed } from './errors.js'
import { untilAborted } from './initialize-wait.js'
import { Session } from './session.js'
import { conditionalJobsReadMethod, supportsConditionalJobsRead } from './session-jobs-capability.js'

type JobsSnapshot = Readonly<{
  jobs: readonly Readonly<SessionJob>[]
  completions: readonly Readonly<SessionJob>[]
  job?: Readonly<SessionJob>
}>

type Baseline = {
  info: InitializeInfo
  generation: number
  jobId: string | undefined
  version: string
  snapshot: JobsSnapshot
}

function ownSnapshot({ jobs, completions, job }: JobsSnapshot): JobsSnapshot {
  // Public job fields are scalar. Copy even in-process replies before admitting a baseline.
  return Object.freeze({
    jobs: Object.freeze(jobs.map((row) => Object.freeze({ ...row }))),
    completions: Object.freeze(completions.map((row) => Object.freeze({ ...row }))),
    ...(job && { job: Object.freeze({ ...job }) }),
  })
}

const invalidated = () => new TransportClosed({ reason: 'closed' })

/** A disposable reader for one session. Only the current target can have a complete baseline. */
export function createSessionJobsPoller(session: Pick<Session, 'id' | 'jobsRead'>) {
  // Scoped permission views, overridden methods and embedded sessions keep their original read path.
  const native =
    session instanceof Session && session.jobsRead === Session.prototype.jobsRead ? session : undefined
  const client = native?.client
  const sessionId = session.id
  let baseline: Baseline | undefined
  let pending: AbortController | undefined
  let disposed = false
  let mode: 'ordinary' | 'conditional' | undefined
  let epoch = 0
  const invalidate = () => {
    epoch++
    baseline = undefined
    pending?.abort(invalidated())
  }
  const off = [
    client?.on('reconnecting', invalidate),
    client?.on('connectionStateChanged', (state) => {
      if (state === 'closed') invalidate()
    }),
    client?.on('generationChanged', (event) => {
      if ((event as { sessionId: string }).sessionId === sessionId) invalidate()
    }),
  ]

  return {
    get mode() {
      return mode
    },
    get epoch() {
      return epoch
    },
    async read(jobId?: string): Promise<{ changed: boolean; snapshot: JobsSnapshot }> {
      if (disposed) throw invalidated()
      if (pending) invalidate()
      const request = new AbortController()
      const { signal } = request
      pending = request
      mode = undefined
      const generation = native?.generation ?? 0
      const checkCurrent = () => {
        signal.throwIfAborted()
        if (session.id !== sessionId || (native && (native.closed || native.generation !== generation)))
          throw invalidated()
      }
      try {
        if (!client) {
          mode = 'ordinary'
          const snapshot = await untilAborted(
            () => (jobId ? session.jobsRead(jobId) : session.jobsRead()),
            signal,
          )
          checkCurrent()
          return { changed: true, snapshot }
        }
        const info = await untilAborted(() => client.initialize(), signal)
        checkCurrent()
        const params = { sessionId, ...(jobId ? { jobId } : {}) }
        const options: CallOptions = {
          signal,
          checkCapabilities(current) {
            checkCurrent()
            if (current !== info) throw invalidated()
          },
        }
        if (!supportsConditionalJobsRead(info)) {
          mode = 'ordinary'
          baseline = undefined
          const snapshot = await client.request('_agnes/v1/session.jobs.read', params, options)
          checkCurrent()
          return { changed: true, snapshot }
        }
        mode = 'conditional'
        if (baseline?.info !== info || baseline.generation !== generation || baseline.jobId !== jobId)
          baseline = undefined
        const ifVersion = baseline?.version
        const result = await client.request(
          conditionalJobsReadMethod,
          { ...params, ...(ifVersion ? { ifVersion } : {}) },
          options,
        )
        checkCurrent()
        if (!result.changed) {
          if (!baseline || result.version !== ifVersion)
            throw new ProtocolViolation('Session jobs unchanged reply has no matching complete baseline')
          return { changed: false, snapshot: baseline.snapshot }
        }
        if (jobId && result.snapshot.job && result.snapshot.job.id !== jobId)
          throw new ProtocolViolation('Session jobs reply contains detail for a different job')
        const snapshot = ownSnapshot(result.snapshot)
        baseline = { info, generation, jobId, version: result.version, snapshot }
        return { changed: true, snapshot }
      } catch (cause) {
        if (pending === request) baseline = undefined
        throw cause
      } finally {
        if (pending === request) pending = undefined
      }
    },
    dispose() {
      disposed = true
      invalidate()
      for (const unsubscribe of off) unsubscribe?.()
    },
  }
}
