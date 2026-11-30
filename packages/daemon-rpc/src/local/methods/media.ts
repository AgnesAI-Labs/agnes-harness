import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { type MediaService, MediaServiceError } from '@agnes/host'
import {
  type MediaGenerateParams,
  type MediaHistoryDeleteParams,
  type MediaHistoryListParams,
  type MediaHistoryReadParams,
  type MediaJobCancelParams,
  type MediaJobStatusParams,
  rpcError,
} from '@agnes/protocol'

function mediaRpcError(error: unknown): unknown {
  if (!(error instanceof MediaServiceError)) return error
  switch (error.code) {
    case 'unavailable':
      return rpcError('SEMANTIC_REJECTED', { reason: 'MEDIA_UNAVAILABLE', message: error.message })
    case 'ambiguous':
      return rpcError('SEMANTIC_REJECTED', { reason: 'MEDIA_AMBIGUOUS', message: error.message })
    case 'unsupported':
      return rpcError('SEMANTIC_REJECTED', { reason: 'MEDIA_UNSUPPORTED', message: error.message })
    case 'timeout':
      return rpcError('REQUEST_TIMEOUT', { reason: 'media', message: error.message })
    case 'provider':
      return rpcError('SEMANTIC_REJECTED', {
        reason: 'MEDIA_PROVIDER',
        code: error.detail.providerCode ?? 'TRANSPORT',
        retryable: error.detail.retryable ?? false,
        ...(error.detail.retryAfterMs === undefined ? {} : { retryAfterMs: error.detail.retryAfterMs }),
        message: error.message,
      })
  }
}

/** Registers `_agnes/v1/media.*` client RPC methods for the standalone Media Studio page. */
export function registerMedia(ep: LocalEndpoint, deps: { service: MediaService }): void {
  ep.register('_agnes/v1/media.catalog', async () => deps.service.catalog())

  ep.register('_agnes/v1/media.generate', async (params, ctx) => {
    try {
      return await deps.service.generateForStudio(params as MediaGenerateParams, ctx.signal)
    } catch (error) {
      throw mediaRpcError(error)
    }
  })

  ep.register('_agnes/v1/media.job.list', async () => ({ jobs: deps.service.listJobs() }))

  ep.register('_agnes/v1/media.job.status', async (params) => {
    const p = params as MediaJobStatusParams
    const job = deps.service.getJob(p.jobId)
    if (!job) throw rpcError('SEMANTIC_REJECTED', { reason: 'MEDIA_JOB_NOT_FOUND' })
    return { job }
  })

  ep.register('_agnes/v1/media.job.cancel', async (params) => {
    const p = params as MediaJobCancelParams
    const job = deps.service.cancelJob(p.jobId)
    if (!job) throw rpcError('SEMANTIC_REJECTED', { reason: 'MEDIA_JOB_NOT_FOUND' })
    return { job }
  })

  ep.register('_agnes/v1/media.history.list', async (params) => {
    const p = (params ?? {}) as MediaHistoryListParams
    const items = await deps.service.listHistory({
      ...(p.kind ? { kind: p.kind } : {}),
      ...(p.limit === undefined ? {} : { limit: p.limit }),
    })
    return { items }
  })

  ep.register('_agnes/v1/media.history.read', async (params) => {
    const p = params as MediaHistoryReadParams
    const chunk = await deps.service.readHistory(p.id, p.offset, p.length)
    if (!chunk) throw rpcError('SEMANTIC_REJECTED', { reason: 'MEDIA_NOT_FOUND' })
    return chunk
  })

  ep.register('_agnes/v1/media.history.delete', async (params) => {
    const p = params as MediaHistoryDeleteParams
    const deleted = await deps.service.deleteHistory(p.id)
    return { deleted }
  })
}
