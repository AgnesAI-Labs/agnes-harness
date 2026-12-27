import type { RequestBody } from '@agnes/protocol'
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  ProviderStreamOptions,
  ProviderStreams,
} from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { azureOpenAIResponsesApi } from '@earendil-works/pi-ai/api/azure-openai-responses.lazy'
import { bedrockConverseStreamApi } from '@earendil-works/pi-ai/api/bedrock-converse-stream.lazy'
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy'
import { googleVertexApi } from '@earendil-works/pi-ai/api/google-vertex.lazy'
import { mistralConversationsApi } from '@earendil-works/pi-ai/api/mistral-conversations.lazy'
import { openAICodexResponsesApi } from '@earendil-works/pi-ai/api/openai-codex-responses.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { piMessagesApi } from '@earendil-works/pi-ai/api/pi-messages.lazy'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'

/**
 * The wire library's implementations, addressed by the api a route declared. Each entry is a lazy
 * wrapper: the protocol module behind it is imported the first time a request uses it.
 */
const APIS: Record<string, () => ProviderStreams> = {
  'anthropic-messages': anthropicMessagesApi,
  'azure-openai-responses': azureOpenAIResponsesApi,
  'bedrock-converse-stream': bedrockConverseStreamApi,
  'google-generative-ai': googleGenerativeAIApi,
  'google-vertex': googleVertexApi,
  'mistral-conversations': mistralConversationsApi,
  'openai-codex-responses': openAICodexResponsesApi,
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
  'pi-messages': piMessagesApi,
}

export const PI_ADAPTER_APIS: readonly string[] = Object.freeze(Object.keys(APIS))

/**
 * One request, over the implementation for the api the route declared.
 *
 * The library ships a dispatcher that does this same job, and this exists to avoid it. That
 * dispatcher fills a missing key in from the environment, choosing which variable to read from the
 * model's *provider name* while still sending the request to the model's *declared endpoint* — so a
 * route named after one of the library's builtin providers and pointed anywhere would carry the
 * operator's key for that provider to that anywhere. Dispatching by api removes that dispatcher
 * credential fallback. Cache retention is pinned by streamOptions instead of inherited from
 * PI_CACHE_RETENTION in the environment.
 *
 * It is also the entrypoint the library's own header schedules for deletion, which is a second
 * reason not to build on it.
 */
export function streamOverApi(
  model: Model<Api>,
  context: Context,
  options?: ProviderStreamOptions,
): AssistantMessageEventStream {
  const api = APIS[model.api]
  // The same failure the dispatcher raised for an api it had no implementation for, and raised the
  // same way: a route declaring an api this library cannot speak is a configuration mistake.
  if (!api) throw new Error(`No API provider registered for api: ${model.api}`)
  return api().stream(model, normalizeContext(context), options)
}

/**
 * The apis whose client library carries a credential chain of its own. Given no key, neither of
 * these fails: the AWS SDK signs with whatever identity the host exports or its instance metadata
 * service hands out, and the Google SDK walks Application Default Credentials — a service-account
 * file, the metadata server, a gcloud login — mints a token and sends it. Either way the credential
 * goes to the endpoint the route declared.
 *
 * So on these two "no credential" is not a statement about the request. It is a request for the
 * host's AWS or GCP identity, made by a route that never named one. The adapter refuses it; the
 * other eight apis raise their own "no API key" and need no help here.
 */
export const AMBIENT_CREDENTIAL_APIS: ReadonlySet<string> = new Set([
  'bedrock-converse-stream',
  'google-vertex',
])

type JsonObject = Record<string, unknown>
const object = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const gemini = /^(?:google\/)?gemini-/i
const claude = /^(?:anthropic\/)?claude-/i
const signaturePrefix = 'gemini-tool-calls-v1:'
type CallSignature = { direct?: string; google?: string }
type Replay = { thinking: string | undefined; calls: Array<CallSignature & { name: string }> }

/** Only a matching route/model's trusted signature reaches the adapter through Core's replay boundary. */
export function decodeToolReplay(signature: string | undefined): Replay | undefined {
  if (!signature?.startsWith(signaturePrefix)) return
  try {
    const value: unknown = JSON.parse(
      Buffer.from(signature.slice(signaturePrefix.length), 'base64url').toString('utf8'),
    )
    if (
      object(value) &&
      (value.thinking === undefined || typeof value.thinking === 'string') &&
      Array.isArray(value.calls) &&
      value.calls.every(
        (c) =>
          object(c) &&
          typeof c.name === 'string' &&
          (c.direct === undefined || typeof c.direct === 'string') &&
          (c.google === undefined || typeof c.google === 'string'),
      )
    )
      return { thinking: value.thinking, calls: value.calls }
  } catch {
    /* Old or invalid replay metadata carries no tool signatures. */
  }
  return undefined
}

/** pi assembles interleaved argument deltas by call index/id but drops Google extension fields.
 * Capture those fields on the same attempt, then order them by the completed tool blocks.
 * Core remints call ids, so its durable message signature uses positions within that assistant batch. */
export function geminiToolSignatures(api: string, model: string) {
  if (api !== 'openai-completions' || !gemini.test(model)) return
  const byId = new Map<string, CallSignature>()
  const byIndex = new Map<number, CallSignature>()
  const ordered = new Set<CallSignature>()
  return {
    observe(chunk: unknown) {
      if (!object(chunk) || !Array.isArray(chunk.choices)) return
      const calls: unknown = chunk.choices[0]?.delta?.tool_calls
      if (!Array.isArray(calls)) return
      for (const call of calls) {
        if (!object(call)) continue
        const { id, index, extra_content: extra } = call
        const signature =
          (typeof index === 'number' && byIndex.get(index)) ||
          (typeof id === 'string' && id && byId.get(id)) ||
          {}
        ordered.add(signature)
        if (typeof id === 'string' && id) byId.set(id, signature)
        if (typeof index === 'number') byIndex.set(index, signature)
        if (typeof call.thought_signature === 'string' && call.thought_signature)
          signature.direct = call.thought_signature
        if (
          object(extra) &&
          object(extra.google) &&
          typeof extra.google.thought_signature === 'string' &&
          extra.google.thought_signature
        )
          signature.google = extra.google.thought_signature
      }
    },
    encode(message: AssistantMessage, thinking?: string) {
      const inStreamOrder = [...ordered]
      const calls = message.content
        .filter((b) => b.type === 'toolCall')
        .map((call, i) => ({ name: call.name, ...(call.id ? byId.get(call.id) : inStreamOrder[i]) }))
      if (!calls.some((c) => c.direct || c.google)) return thinking
      return signaturePrefix + Buffer.from(JSON.stringify({ thinking, calls }), 'utf8').toString('base64url')
    },
  }
}

/** Apply the gateway extensions before the payload size and byte-hash checks. */
export function compatiblePayload(api: string, payload: unknown, req: RequestBody, dropThinking: boolean) {
  if (api !== 'openai-completions' || !object(payload)) return
  if (claude.test(req.model)) {
    delete payload.store
    const thinking = req.sampling?.thinking
    const extended =
      (thinking && thinking !== 'off') ||
      (object(payload.thinking) && ['enabled', 'adaptive'].includes(String(payload.thinking.type)))
    if (extended && payload.temperature !== 1) delete payload.temperature
    return
  }
  if (dropThinking || !gemini.test(req.model) || !Array.isArray(payload.messages)) return
  const batches = payload.messages.filter((m) => m?.role === 'assistant' && m.tool_calls?.length)
  let batch = 0
  for (const message of req.messages) {
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue
    const sent: unknown = batches[batch++]?.tool_calls
    const signed = message.content.find(
      (c) => c.type === 'thinking' && c.signature?.startsWith(signaturePrefix),
    )
    const replay = signed?.type === 'thinking' ? decodeToolReplay(signed.signature) : undefined
    if (
      !replay ||
      !Array.isArray(sent) ||
      sent.length !== replay.calls.length ||
      sent.length !== message.toolCalls.length
    )
      continue
    if (
      !message.toolCalls.every(
        (call, i) => sent[i]?.id === call.toolUseId && call.name === replay.calls[i]?.name,
      )
    )
      continue
    for (const [i, signature] of replay.calls.entries()) {
      if (signature.direct) sent[i].thought_signature = signature.direct
      if (signature.google)
        sent[i].extra_content = {
          ...sent[i].extra_content,
          google: { ...sent[i].extra_content?.google, thought_signature: signature.google },
        }
    }
  }
}

// Only the async iteration is used, so that is all this asks for: a test can hand in a plain async
// generator, and the real function satisfies it because its stream is one.
export type PiStream = (
  model: Model<Api>,
  context: Context,
  options?: ProviderStreamOptions,
) => AsyncIterable<AssistantMessageEvent>
