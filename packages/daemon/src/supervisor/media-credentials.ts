import type { StartSupervisorOptions } from './assembly-options.js'
import type { NoticeEmitter, WorkerPool } from './worker-pool.js'

/** The credential is already gone. Refresh the current shared Host before notifying local clients. */
export function mediaCredentialDeleted(
  pool: Pick<WorkerPool, 'businessWorker' | 'waitForStarting'>,
  notices: NoticeEmitter,
  audit?: StartSupervisorOptions['audit'],
) {
  return async (id: string) => {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await pool.waitForStarting('@shared')
          const link = pool.businessWorker()?.link
          if (!link) return
          const reply = await link.command('configuration.refreshMedia', {}, { timeoutMs: 5000 })
          if (pool.businessWorker()?.link !== link) continue
          if (reply && typeof reply === 'object' && 'ok' in reply && reply.ok === true) return
        } catch {
          // Retry lost replies and recheck membership if the worker was replaced.
        }
      }
      audit?.({
        kind: 'worker.log',
        sessionKey: '@shared',
        level: 'warn',
        message: 'Media credential refresh not confirmed',
      })
    } finally {
      notices.emit('credential_deleted', { detail: { id } })
    }
  }
}
