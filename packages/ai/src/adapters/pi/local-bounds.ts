import type { RequestBody } from '@agnes/protocol'
import type { ManualRoute } from './index.js'
import { guardedApis } from './physical-send.js'
import { buffersToolCalls } from './providers/agnes-ai.js'
import { defaultOutputCap, piOutputBounds } from './request-output.js'
import { toContext } from './to-context.js'

/** Text wire formats can quote bytes offline. Measure after schema expansion and contract rendering.
 * The SDK may re-encode arguments as JSON strings and add role, tool and sampling framing.
 * The physical fetch enforces this envelope on the final serialization before admission. */
export function piLocalBounds(decl: ManualRoute | undefined, req: RequestBody, provider?: string) {
  const record = decl?.models.find((model) => model.id === req.model)
  if (!decl || !record || !guardedApis.has(decl.api)) return
  const cap =
    req.sampling?.maxTokens ??
    defaultOutputCap(decl.api, decl.baseUrl, record, buffersToolCalls(decl.baseUrl, provider))
  const output = piOutputBounds(decl.api, record, cap)
  if (req.messages.some((m) => m.content.some((block) => block.type === 'file')))
    return { ...output, inputTokens: Infinity, requestBytes: Infinity }
  const { context } = toContext(req, {
    dropThinking: record.thinkingReplay === 'drop',
    provider: provider ?? decl.route,
    replaySignature: decl.api === 'openai-completions',
  })
  const imageBlocks = req.messages.reduce((n, m) => n + m.content.filter((b) => b.type === 'image').length, 0)
  const fields = [
    context,
    req.model,
    req.sessionKey,
    req.sections,
    req.sampling,
    record.compat,
    record.samplingParams,
    record.thinkingLevelMap,
  ]
  const encoded = JSON.stringify(fields)
  const requestBytes =
    Buffer.byteLength(JSON.stringify(encoded)) +
    1024 +
    128 * (req.messages.length + req.tools.length + imageBlocks)
  // A UTF-8 byte per token covers byte-fallback text tokenization. Count the entire framed
  // envelope, including schema syntax and message boundaries, against the model window.
  return { ...output, inputTokens: imageBlocks ? Infinity : requestBytes, requestBytes }
}
