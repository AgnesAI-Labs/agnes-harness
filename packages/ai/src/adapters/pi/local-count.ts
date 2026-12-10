import { estimateTokens } from '@agnes/extension-api'
import type { CountResult, ModelRecord, RequestBody } from '@agnes/protocol'
import { canonicalJson, sha256Hex } from '../../hash.js'
import type { ManualRoute } from './index.js'
import { guardedApis } from './physical-send.js'
import { wireCompat } from './request-output.js'
import { toContext } from './to-context.js'

export function renderedContext(decl: ManualRoute, record: ModelRecord, req: RequestBody, provider?: string) {
  return toContext(req, {
    dropThinking: record.thinkingReplay === 'drop',
    provider: provider ?? decl.route,
    replaySignature: decl.api === 'openai-completions',
  }).context
}

/** Offline measurement of the contract-prefixed Pi input. Keep block counts independent
 * of schemas, system instructions and transport framing for compaction's content probes. */
export function piLocalCount(
  decl: ManualRoute | undefined,
  req: RequestBody,
  signal: AbortSignal,
  provider?: string,
): CountResult {
  signal.throwIfAborted()
  const record = decl?.models.find((m) => m.id === req.model)
  if (
    !decl ||
    !record ||
    !guardedApis.has(decl.api) ||
    req.messages.some((m) => m.content.some((b) => b.type === 'image' || b.type === 'file'))
  )
    return { source: 'unsupported' }
  const context = renderedContext(decl, record, req, provider)
  const settings = [
    wireCompat(decl.api, decl.baseUrl, record),
    record.samplingParams,
    record.thinkingLevelMap,
  ]
  const modelSnapshot =
    'pi-local-v1:' +
    sha256Hex(
      canonicalJson([
        decl.route,
        decl.api,
        decl.baseUrl,
        record.id,
        provider,
        record.contract_id,
        record.thinkingReplay,
        settings,
      ]),
    )
  // Pi receives section text in systemPrompt. Omit duplicate section copies from framing.
  const system = context.systemPrompt ?? ''
  let tokens = 3 + estimateTokens(system) + estimateTokens(JSON.stringify(settings))
  for (const section of req.sections ?? [])
    if (!system.includes(section.text)) tokens += estimateTokens(section.text)
  for (const tool of context.tools ?? []) tokens += 4 + estimateTokens(JSON.stringify(tool))
  let content = 0
  for (const message of context.messages) {
    tokens += 4
    if (message.role === 'toolResult') tokens += estimateTokens(message.toolCallId + message.toolName)
    if (typeof message.content === 'string') content += estimateTokens(message.content)
    else
      for (const block of message.content) {
        if (block.type === 'text') content += estimateTokens(block.text)
        else if (block.type === 'thinking') {
          content += estimateTokens(block.thinking)
          tokens += estimateTokens(block.thinkingSignature ?? '')
        } else tokens += estimateTokens(JSON.stringify(block))
      }
  }
  return {
    source: 'local-tokenizer',
    tokens: tokens + content,
    contentTokens: { input: content, output: content },
    boundHash: req.derivedHash,
    modelSnapshot,
  }
}
