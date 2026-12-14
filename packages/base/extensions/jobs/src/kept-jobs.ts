import type { Job } from './job-record.js'

/**
 * Per owner, the jobs an unattended turn showed the model as still running, saying nobody would
 * stop them after its answer. Closing the session lets them go instead of stopping them, so a
 * server the task asked to keep up outlives the run; `job_kill` still stops them.
 */
export class KeptJobs {
  private readonly owners = new Map<string, Set<string>>()

  add(ownerKey: string, ids: readonly string[]): void {
    const kept = this.owners.get(ownerKey) ?? new Set<string>()
    for (const id of ids) kept.add(id)
    this.owners.set(ownerKey, kept)
  }

  delete(ownerKey: string): void {
    this.owners.delete(ownerKey)
  }

  /** Lets go of the kept jobs still running, with the persistent shells running them; returns their ids. */
  async release(ownerKey: string, jobs: Map<string, Job> | undefined): Promise<Set<string>> {
    const out = new Set<string>()
    for (const id of this.owners.get(ownerKey) ?? []) {
      const job = jobs?.get(id)
      if (!job || job.view.status !== 'running' || job.cleanupPending) continue
      // A command run in a persistent shell is let go through that shell's own process.
      const holder = job.view.sessionId ? jobs?.get(job.view.sessionId) : job
      if (!holder?.release || holder.view.status !== 'running') continue
      out.add(id)
      out.add(holder.view.id)
    }
    for (const id of out) {
      const job = jobs!.get(id)!
      job.released = true
      await job.release?.().catch(() => undefined)
    }
    return out
  }
}
