import type { RunBootLocalOptions } from './agh-host.js'
import { gatewayResult } from './gateway-result.js'
import type { EvalProxyHandle } from './proxy.js'

export function controlBody(
  proxy: Pick<EvalProxyHandle, 'model' | 'api' | 'reasoningEffort'>,
  prompt: string,
  system: string,
) {
  const responses = proxy.api === 'openai-responses'
  const messages = [
    ...(system ? [{ role: 'system', content: system }] : []),
    { role: 'user', content: prompt },
  ]
  return responses
    ? {
        model: proxy.model,
        input: prompt,
        ...(system ? { instructions: system } : {}),
        reasoning: { effort: proxy.reasoningEffort },
        store: false,
        max_output_tokens: 16384,
      }
    : { model: proxy.model, messages, reasoning_effort: proxy.reasoningEffort, max_tokens: 16384 }
}

export async function textTurn(opts: RunBootLocalOptions, proxy: EvalProxyHandle, system?: string) {
  if (system === undefined) return (await import('./agh-host.js')).runBootLocalTurn(opts, proxy.drain)
  const responses = proxy.api === 'openai-responses'
  const body = controlBody(proxy, opts.prompt, system)
  const started = Date.now()
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 180000)
  let response = ''
  let outcome = 'completed'
  let infraFailed: { reason: string } | null = null
  const result = await gatewayResult(
    opts.proxyRunBaseUrl + (responses ? '/responses' : '/chat/completions'),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + opts.proxyCredential },
      body: JSON.stringify(body),
      signal,
    },
    proxy.api,
    'text',
  )
  if (!result.ok) {
    outcome = result.outcome
    if (outcome === 'UPSTREAM_TRANSPORT') infraFailed = { reason: outcome }
  } else {
    response = result.responseText
  }
  const mainTurnMs = Date.now() - started
  const { incomplete } = await proxy.drain(opts.proxyRunBaseUrl)
  const latencyMs = Date.now() - started
  return {
    response,
    outcome,
    stopReason: (result.ok && result.truncated) || outcome,
    infraFailed,
    blocked: false,
    blockedReasons: [],
    mainTurnMs,
    latencyMs,
    incomplete,
    drainCloseMs: latencyMs - mainTurnMs,
    toolCalls: [],
    permissionDecisions: [],
    duplicateToolCalls: [],
    duplicateToolCallCount: 0,
    compactionCount: 0,
    contextBreakdowns: [],
    ledgerCostSummary: null,
  }
}
