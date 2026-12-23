import type { Job } from './job-record.js'

/** Stop a running or cleanup-pending job, restoring status if stopping rejects. */
export async function stopJob(job: Job): Promise<void> {
  job.view.status = 'killed'
  try {
    await job.stop()
    job.cleanupPending = false
    job.finish(-1)
  } catch (error) {
    job.view.status = 'running'
    throw error
  }
}

/**
 * Per owner, the jobs an unattended turn showed the model as still running, saying nobody would
 * stop them after its answer. Closing the session lets them go instead of stopping them, so a
 * server the task asked to keep up outlives the run; `job_kill`, revocation and disposal still stop them.
 */
export class KeptJobs {
  private readonly owners = new Map<string, Set<string>>()
  private readonly everything = new Set<string>()

  add(ownerKey: string, ids: readonly string[]): void {
    const kept = this.owners.get(ownerKey) ?? new Set<string>()
    for (const id of ids) kept.add(id)
    this.owners.set(ownerKey, kept)
  }

  addAll(ownerKey: string): void {
    this.everything.add(ownerKey)
  }

  deleteJob(ownerKey: string, id: string): void {
    const kept = this.owners.get(ownerKey)
    if (!kept) return
    kept.delete(id)
    if (kept.size === 0) this.owners.delete(ownerKey)
  }

  delete(ownerKey: string): void {
    this.owners.delete(ownerKey)
    this.everything.delete(ownerKey)
  }

  /** Lets go of the kept jobs still running, with the persistent shells running them; returns their ids. */
  async release(ownerKey: string, jobs: Map<string, Job> | undefined): Promise<Set<string>> {
    const byHolder = new Map<Job, Job[]>()
    const ids = this.everything.has(ownerKey)
      ? [...(jobs?.keys() ?? [])]
      : [...(this.owners.get(ownerKey) ?? [])]
    for (const id of ids) {
      const job = jobs?.get(id)
      if (!job || job.view.status !== 'running' || job.cleanupPending) continue
      // A command run in a persistent shell is let go through that shell's own process.
      const holder = job.view.sessionId ? jobs?.get(job.view.sessionId) : job
      if (!holder?.release || holder.view.status !== 'running' || holder.cleanupPending) continue
      const group = byHolder.get(holder) ?? []
      group.push(job)
      byHolder.set(holder, group)
    }
    const out = new Set<string>()
    for (const [holder, group] of byHolder) {
      holder.released = true
      for (const job of group) job.released = true
      try {
        await holder.release!()
        out.add(holder.view.id)
        for (const job of group) out.add(job.view.id)
      } catch {
        // Release failed: leave the holder and its jobs for session close to stop instead of stranding them.
        holder.released = false
        for (const job of group) job.released = false
      }
    }
    return out
  }

  /** Release kept jobs when allowed, stop the rest, and reject with an AggregateError if any stop fails. */
  async drainOwner(
    ownerKey: string,
    jobs: Map<string, Job> | undefined,
    releaseKept: boolean,
  ): Promise<void> {
    const kept = releaseKept ? await this.release(ownerKey, jobs) : new Set<string>()
    const failures = await Promise.allSettled(
      [...(jobs?.values() ?? [])]
        .filter(
          (job) =>
            (job.view.status === 'running' || job.cleanupPending) &&
            !job.released &&
            job.view.kind !== 'child' &&
            !kept.has(job.view.id),
        )
        .map((job) => stopJob(job)),
    )
    if (failures.some((result) => result.status === 'rejected'))
      throw new AggregateError(
        failures.filter((result) => result.status === 'rejected').map((result) => result.reason),
        'job shutdown failed',
      )
  }
}
