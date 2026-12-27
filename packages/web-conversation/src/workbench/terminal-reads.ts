import type { Session } from '@agnes/sdk/browser'
import { appServerErrorMessage } from '@agnes/web-ui'
import { workbenchJobsPoller } from './file-read-scope.js'

function readErrorCode(cause: unknown) {
  return (cause as { data?: { code?: string } } | null | undefined)?.data?.code
}

export function terminalReadError(cause: unknown, locale: string): string | undefined {
  const message = appServerErrorMessage(cause, locale)
  if (message || readErrorCode(cause) !== 'INTERNAL') return message
  const { diagnosticId } = (cause as { data: { diagnosticId?: unknown } }).data
  return appServerErrorMessage({ data: { code: 'INTERNAL_ERROR', diagnosticId } }, locale)
}

function blocksListRecovery(code: string | undefined) {
  return (
    code === 'CAPABILITY_DENIED' ||
    code === 'AUTH_INVALID' ||
    code === 'CLAIM_DENIED' ||
    code === 'SESSION_NOT_FOUND' ||
    code === 'REQUEST_TIMEOUT' ||
    code === 'RESULT_INVALID'
  )
}

/** A detail failure never uses a conditional list response as its detail snapshot. */
export function terminalReads(session: Session) {
  const reader = workbenchJobsPoller(session)
  let discover: { target: string; cause: unknown; epoch: number } | undefined
  const recoverList = async (target: string, cause: unknown, ambiguous: boolean) => {
    const { snapshot } = await reader.read()
    if (snapshot.jobs.some((job) => job.id === target) || (ambiguous && snapshot.jobs.length >= 128))
      throw cause
    return { snapshot, detailMissing: true }
  }
  return {
    get epoch() {
      return reader.epoch
    },
    async read(target: string | undefined, visible: () => boolean) {
      const discovery = discover
      discover = undefined
      if (discovery && discovery.epoch === reader.epoch && discovery.target === target)
        return recoverList(discovery.target, discovery.cause, true)
      try {
        const { changed, snapshot } = await reader.read(target)
        return changed ? { snapshot, detailMissing: false } : undefined
      } catch (cause) {
        const code = readErrorCode(cause)
        const kind = (cause as { kind?: string } | null | undefined)?.kind
        if (
          !target ||
          !visible() ||
          !reader.mode ||
          blocksListRecovery(code) ||
          (kind && kind !== 'json-rpc')
        )
          throw cause
        if (reader.mode === 'conditional') {
          if (code === 'INTERNAL_ERROR' || code === 'INTERNAL') {
            // A sanitized detail error can mean the job disappeared. Keep its diagnostic while
            // checking the list separately on the next visible poll.
            discover = { target, cause, epoch: reader.epoch }
            throw cause
          }
          const missing =
            code === 'JOB_NOT_FOUND' ||
            (cause instanceof Error && /^JOB_NOT_FOUND(?:$|:)/.test(cause.message))
          if (!missing) throw cause
        }
        return recoverList(target, cause, false)
      }
    },
    dispose() {
      discover = undefined
      reader.dispose()
    },
  }
}
