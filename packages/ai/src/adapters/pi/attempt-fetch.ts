import type { ModelAdapterAttemptObservation } from '@agnes/extension-api'
import type { ResponseMeta } from '@agnes/protocol'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AdapterStreamOptions } from '../../adapter.js'
import { sha256Hex } from '../../hash.js'
import { observeBounded } from '../../passive-observer.js'
import { responseRetryPolicy } from '../../retry.js'
import { observeBadRequest } from './bad-request-response.js'
import type { BadRequestBody } from './errors.js'
import { networkFailure, watchResponse } from './network.js'
import { responseMeta } from './translate.js'

/** All observations belong to one HTTP attempt, including headers arriving after cancellation. */
export function attemptTransport(
  opts: AdapterStreamOptions,
  transforms: Array<{ event: string; ext: string }>,
  checkPayloadBytes: (size: number) => void,
  send: typeof fetch,
  finishGraceMs: number | undefined,
  onMinimum: (retryCount: number, deadline: number) => void,
) {
  const missingUsage = new WeakSet<ResponseMeta>()
  const finishing = new WeakMap<ResponseMeta, () => void>()
  const failures = new WeakMap<ResponseMeta, NonNullable<ReturnType<typeof networkFailure>>>()
  const retryPolicies = new WeakMap<ResponseMeta, ReturnType<typeof responseRetryPolicy>>()
  // Private per-response evidence. Only the protocol's existing metadata is copied into events.
  const badRequests = new WeakMap<ResponseMeta, { verdict: BadRequestBody }>()
  const fetchBody =
    (
      wire: ResponseMeta,
      observed: ModelAdapterAttemptObservation,
      retryCount: number,
      model: Model<Api>,
    ): typeof globalThis.fetch =>
    async (input, init) => {
      const request = new Request(input, init)
      const bytes = new Uint8Array(await request.clone().arrayBuffer())
      checkPayloadBytes(bytes.byteLength)
      opts.reportSent?.({ sentHash: sha256Hex(bytes), transforms })
      const reportRequest = opts.reportRequest
      if (reportRequest) {
        try {
          await observeBounded(request.signal, () =>
            reportRequest(JSON.parse(new TextDecoder().decode(bytes)), observed.attemptId),
          )
        } catch {
          /* JSON capture is passive and never includes transport headers. */
        }
      }
      observed.adapter.endpoint = `${new URL(request.url).origin}${new URL(request.url).pathname}`
      observed.status = 'sent'
      opts.reportDispatch?.()
      try {
        failures.delete(wire)
        const response = await send(request)
        const policy = responseRetryPolicy(response.headers)
        retryPolicies.set(wire, policy)
        if (
          !response.ok &&
          !policy.refused &&
          policy.retryAt !== undefined &&
          (response.status === 408 || response.status === 429 || response.status >= 500)
        )
          onMinimum(retryCount, policy.retryAt)
        Object.assign(wire, responseMeta(response))
        if (response.status === 400) {
          const observation: { verdict: BadRequestBody } = { verdict: 'conflict' }
          badRequests.set(wire, observation)
          observation.verdict = await observeBadRequest(response, model, request.signal)
        } else badRequests.delete(wire)
        if (finishGraceMs !== undefined && response.ok) missingUsage.add(wire)
        return watchResponse(
          response,
          (error) => {
            const failure = networkFailure(error, 'body')
            if (failure) failures.set(wire, failure)
          },
          finishGraceMs,
          finishing.get(wire),
          () => missingUsage.delete(wire),
        )
      } catch (error) {
        const failure = networkFailure(error, 'connect')
        if (failure) failures.set(wire, failure)
        throw error
      }
    }
  return { missingUsage, finishing, failures, retryPolicies, badRequests, fetchBody }
}
