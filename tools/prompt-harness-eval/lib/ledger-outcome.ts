import { infraFromLedger, isInfraStatus } from '../../rsi-eval/infra.js'
import type { LedgerRow } from './agh-host.js'

export interface ProxyReceipt {
  id: string
  status: number
}

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
const httpStatus = (value: unknown) => (/^[1-5]\d{2}$/.test(String(value)) ? Number(value) : undefined)

export function ledgerOutcome(mainRows: LedgerRow[], proxy: readonly ProxyReceipt[] = []) {
  const i = mainRows.findLastIndex((r) => r.type === 'turn/end')
  const end = mainRows[i]?.data
  if (end?.reason !== 'error') return { infra: undefined, contractOutcome: undefined }
  const error = fields(end.error)
  const before = mainRows.slice(0, i)
  const turn = before.slice(before.findLastIndex((r) => r.type === 'turn/start' || r.type === 'turn/end') + 1)
  const cost = turn.findLast((r) => r.type === 'cost/ledger' && r.data?.purpose === 'inference')?.data
  const settlement =
    cost?.effectId &&
    turn.findLast((r) => r.type === 'effect/settled' && r.data?.effectId === cost.effectId)?.data
  const failed = settlement ? fields(settlement).outcome === 'error' : cost?.interrupted === true
  const receipt = fields(failed ? cost?.response : undefined)
  const id = fields(receipt.headers)['x-request-id'] ?? receipt.id
  const matched = proxy.find((p) => p.id === id)
  // Without a correlation ID only an unambiguous failed request can explain a redacted diagnostic.
  const soleFailure =
    !id && proxy.length === 1 && (!cost || failed) && proxy[0]!.status >= 400 ? proxy[0] : undefined
  const received = httpStatus(receipt.status)
  const diagnostic =
    httpStatus(error.status) ??
    httpStatus(error.statusCode) ??
    httpStatus(
      String(error.message).match(
        /\b(?:status(?:[_\s-]?code)?\s*[:=]?\s*|HTTP(?:\/[\d.]+)?\s+)([1-5]\d{2})\b/i,
      )?.[1],
    )
  const status =
    received ??
    (matched?.status === 599 ? undefined : matched?.status) ??
    diagnostic ??
    matched?.status ??
    soleFailure?.status
  if (status !== undefined && status >= 400) {
    return isInfraStatus(status)
      ? { infra: { reason: 'HTTP ' + status, status }, contractOutcome: undefined }
      : { infra: undefined, contractOutcome: 'REQUEST_CONTRACT_HTTP_' + status }
  }
  // A 2xx receipt only confirms response headers, not delivery of a complete SSE stream.
  const fallback = infraFromLedger(mainRows, 0)
  const broken =
    matched?.status === 599 ||
    error.code === 'TRANSPORT' ||
    /\b(?:premature close|stream (?:aborted|terminated|interrupted)|connection reset)\b/i.test(
      String(error.message),
    )
  const infra = broken ? { reason: 'Interrupted transport', status } : fallback
  return { infra, contractOutcome: undefined }
}
