import type { SessionOption } from '@agnes/web-ui'
import { useSyncExternalStore } from 'react'
import { createJobsApi, createJobsBinding, createJobsSessions, jobsBindings } from './jobs-source.js'

export interface SessionJob {
  id: string
  owner?: 'human' | 'agent'
  kind: 'shell' | 'shell-session' | 'pty' | 'child'
  command: string
  cwd: string
  status: 'running' | 'completed' | 'failed' | 'killed'
  code: number | null
  shell?: 'bash' | 'zsh' | 'pwsh'
  stdout?: string
  stderr?: string
  truncated: boolean
}
export interface JobsSnapshot {
  jobs: SessionJob[]
  completions: SessionJob[]
  job?: SessionJob
}

export type JobsSessionSource = {
  list(): Promise<SessionOption[]>
  listPage?(cursor?: string): Promise<{ items: SessionOption[]; next?: string }>
  current(): string | undefined
  call?(method: string, params: Record<string, unknown>): Promise<unknown>
}

const currentSource = () => jobsBindings.getSnapshot().source
const hasJobsSessions = () => currentSource() !== undefined

export function sessionJobsApi() {
  return createJobsApi(currentSource)
}

/** Host injects its existing authorized session client, rather than opening a second connection. */
export function bindJobsSessions(source: JobsSessionSource): () => void {
  const binding = createJobsBinding(jobsBindings.getSnapshot().generation + 1, source)
  jobsBindings.set(binding)
  return () => {
    if (binding.isCurrent()) jobsBindings.set(createJobsBinding(binding.generation + 1))
  }
}

export function useJobsAvailable(): boolean {
  return useSyncExternalStore(jobsBindings.subscribe, hasJobsSessions)
}

export function jobsSessions(): JobsSessionSource {
  return createJobsSessions(currentSource)
}
