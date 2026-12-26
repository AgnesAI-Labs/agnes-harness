import { createExternalStore } from '@agnes/web-ui'
import type { JobsSessionSource, JobsSnapshot } from './jobs-api.js'

type GetSource = () => JobsSessionSource | undefined

export function createJobsApi(getSource: GetSource) {
  async function call(sessionId: string, input: Record<string, unknown>, effect: boolean) {
    const source = getSource()
    if (!source?.call) throw new Error('session jobs unavailable')
    const result = await source.call(
      effect ? '_agnes/v1/session.jobs.control' : '_agnes/v1/session.jobs.read',
      {
        ...input,
        sessionId,
        ...(effect ? { commandId: crypto.randomUUID() } : {}),
      },
    )
    if (!effect) return result
    if (!result || typeof result !== 'object' || !('output' in result))
      throw new Error('invalid session jobs result')
    return result.output
  }
  return {
    async read(sessionId: string, jobId?: string): Promise<JobsSnapshot> {
      const value = await call(sessionId, jobId ? { jobId } : {}, false)
      if (
        !value ||
        typeof value !== 'object' ||
        !('jobs' in value) ||
        !Array.isArray(value.jobs) ||
        !('completions' in value) ||
        !Array.isArray(value.completions)
      )
        throw new Error('invalid jobs snapshot')
      return value as JobsSnapshot
    },
    async control(sessionId: string, input: Record<string, unknown>): Promise<unknown> {
      return call(sessionId, input, true)
    },
  }
}

export function createJobsSessions(getSource: GetSource): JobsSessionSource {
  return {
    list: () => {
      const source = getSource()
      return source ? source.list() : Promise.reject(new Error('Sessions unavailable'))
    },
    current: () => getSource()?.current(),
  }
}

export function createJobsBinding(generation: number, source?: JobsSessionSource) {
  const isCurrent = (): boolean => jobsBindings.getSnapshot().generation === generation
  const getSource = () => (isCurrent() ? source : undefined)
  const sessions = createJobsSessions(getSource)
  // A continuation belongs to one binding, never to the dynamic jobsSessions() facade.
  if (source?.listPage) {
    sessions.listPage = async (cursor) => {
      const current = getSource()
      if (!current?.listPage) throw new Error('Sessions unavailable')
      const page = await current.listPage(cursor)
      if (!isCurrent()) throw new Error('Sessions unavailable')
      return page
    }
  }
  return { generation, source, isCurrent, api: createJobsApi(getSource), sessions }
}

export const jobsBindings = createExternalStore(createJobsBinding(0))
