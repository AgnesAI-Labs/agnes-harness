import { isInfraStatus } from '../../rsi-eval/infra.js'

import type { EvalApiProtocol } from './proxy.js'

type GatewayResult =
  | {
      ok: true
      data: Record<string, unknown>
      responseText: string
      truncated?: 'length' | 'max_output_tokens'
    }
  | { ok: false; outcome: string; status: number }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
// Undefined means a malformed reply. A valid BFCL function call may have no prose.
function responseText(
  data: Record<string, unknown>,
  api: EvalApiProtocol,
  capped: boolean,
  textOnly: boolean,
): string | undefined {
  if (data.error) return
  if (api === 'openai-completions') {
    if (!Array.isArray(data.choices) || data.choices.length !== 1) return
    const choice = data.choices[0]
    if (!object(choice) || !object(choice.message) || choice.message.role !== 'assistant') return
    const msg = choice.message
    if (msg.tool_calls != null && !Array.isArray(msg.tool_calls)) return
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      if (
        textOnly ||
        choice.finish_reason !== 'tool_calls' ||
        !msg.tool_calls.every(
          (c) =>
            object(c) &&
            text(c.id) &&
            c.type === 'function' &&
            object(c.function) &&
            text(c.function.name) &&
            typeof c.function.arguments === 'string',
        )
      )
        return
      return text(msg.content) ? msg.content : ''
    }
    if (choice.finish_reason === 'stop' || capped) {
      if (text(msg.content)) return msg.content
      if (text(msg.refusal)) return msg.refusal
    }
    return
  }

  if ((data.status !== 'completed' && !capped) || !Array.isArray(data.output)) return
  const visible: string[] = []
  const refusals: string[] = []
  let bfclAnswer = false
  for (const item of data.output) {
    if (
      !object(item) ||
      (item.status != null && item.status !== 'completed' && !(capped && item.status === 'incomplete'))
    )
      return
    if (item.type === 'reasoning') continue
    if (
      !textOnly &&
      item.type === 'function_call' &&
      text(item.call_id) &&
      text(item.name) &&
      typeof item.arguments === 'string'
    ) {
      bfclAnswer = true
      continue
    }
    if (item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) return
    if (!textOnly && !item.content.length) return
    for (const block of item.content) {
      if (!object(block)) return
      const value =
        block.type === 'output_text' ? block.text : block.type === 'refusal' ? block.refusal : undefined
      if (typeof value !== 'string' || (!textOnly && !text(value))) return
      if (block.type === 'output_text') visible.push(value)
      else refusals.push(value)
    }
  }
  const answer = visible.join('')
  if (text(answer)) return answer
  const refusal = refusals.join('')
  return text(refusal) || bfclAnswer ? refusal : undefined
}

export async function gatewayResult(
  url: string,
  options: RequestInit,
  api: EvalApiProtocol,
  purpose: 'text' | 'bfcl' = 'bfcl',
): Promise<GatewayResult> {
  let status = 0
  try {
    const response = await fetch(url, options)
    status = response.status
    if (!response.ok) {
      await response.body?.cancel()
      return {
        ok: false,
        status,
        outcome: isInfraStatus(status) ? 'UPSTREAM_TRANSPORT' : 'REQUEST_CONTRACT_HTTP_' + status,
      }
    }
    const data: unknown = await response.json()
    if (object(data)) {
      const truncated =
        purpose !== 'text'
          ? undefined
          : api === 'openai-completions' &&
              Array.isArray(data.choices) &&
              data.choices[0]?.finish_reason === 'length'
            ? 'length'
            : api === 'openai-responses' &&
                data.status === 'incomplete' &&
                object(data.incomplete_details) &&
                data.incomplete_details.reason === 'max_output_tokens'
              ? 'max_output_tokens'
              : undefined
      const answer = responseText(data, api, !!truncated, purpose === 'text')
      if (answer !== undefined)
        return { ok: true, data, responseText: answer, ...(truncated && { truncated }) }
    }
    return { ok: false, status, outcome: 'REQUEST_CONTRACT_RESPONSE' }
  } catch (err) {
    if (options.signal?.aborted) return { ok: false, status, outcome: 'TIMEOUT_MODEL_LATENCY' }
    if (err instanceof SyntaxError) return { ok: false, status, outcome: 'REQUEST_CONTRACT_RESPONSE' }
    if (err instanceof TypeError) return { ok: false, status, outcome: 'UPSTREAM_TRANSPORT' }
    throw err
  }
}
