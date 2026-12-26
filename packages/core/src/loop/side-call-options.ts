import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { SideCallOptions } from '@agnes/extension-api'
import {
  inspectJsonData,
  type JsonValue,
  type ModelRecord,
  type RequestBody,
  validateAgainst,
} from '@agnes/protocol'
import { RequestMessage as MessageSchema, ThinkingLevel as ThinkingSchema } from '@agnes/protocol/gen/model'
import { ownData } from '../orchestrator/side-call-terminal.js'

const LABEL = /^[a-z][a-z0-9._-]{0,63}$/u
const MAX_BYTES = 1_048_576
const MAX_SYSTEM_CHARS = 1_048_576

/** What a side call sends, checked and frozen. Session and background calls share these checks. */
export type SideCallContent = Readonly<{
  output: 'text' | 'json'
  system: string
  messages: RequestBody['messages']
  sampling: RequestBody['sampling']
  payload: JsonValue | undefined
  payloadBytes: number | null
}>

export const sideCallEnvelope = (reason: string, message: string) =>
  new CoreError('E_ENVELOPE', message, { reason })

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function messagesOf(value: unknown): RequestBody['messages'] {
  if (value === undefined) return []
  let messages: unknown
  try {
    messages = structuredClone(value)
  } catch {
    messages = undefined
  }
  if (
    !Array.isArray(messages) ||
    messages.some(
      (message) =>
        !validateAgainst(MessageSchema, message).ok ||
        (message.role !== 'user' && message.role !== 'assistant') ||
        Object.hasOwn(message, 'toolCalls'),
    )
  )
    throw sideCallEnvelope('messages', 'Side call messages are user and assistant content with no tool calls')
  return deepFreeze(messages as RequestBody['messages'])
}

function samplingOf(value: unknown): RequestBody['sampling'] {
  if (value === undefined) return undefined
  const sampling = ownData(value, [], ['temperature', 'maxTokens', 'thinking'])
  const { temperature, maxTokens, thinking } = sampling ?? {}
  if (
    !sampling ||
    (temperature !== undefined &&
      !(typeof temperature === 'number' && temperature >= 0 && temperature <= 2)) ||
    (maxTokens !== undefined && !(Number.isSafeInteger(maxTokens) && (maxTokens as number) >= 1)) ||
    (thinking !== undefined && !validateAgainst(ThinkingSchema, thinking).ok)
  )
    throw sideCallEnvelope('sampling', 'Side call sampling is invalid')
  return Object.freeze(
    Object.fromEntries(Object.entries(sampling).filter(([, field]) => field !== undefined)),
  ) as RequestBody['sampling']
}

function payloadOf(value: unknown): { payload?: JsonValue; bytes: number | null } {
  if (value === undefined) return { bytes: null }
  const checked = inspectJsonData(value, MAX_BYTES)
  if (!checked.ok)
    throw sideCallEnvelope('payload-size', 'Side call payload must be JSON data of at most 1 MiB')
  // A plain copy in the caller's key order; the adapter receives it as written.
  const payload = deepFreeze(JSON.parse(JSON.stringify(checked.value)) as JsonValue)
  return { payload, bytes: new TextEncoder().encode(canonicalJson(payload)).byteLength }
}

/** Refuses a label that is missing or outside the recorded format. */
export function sideCallLabel(options: Partial<SideCallOptions>): string {
  const { label } = options
  if (typeof label !== 'string' || !LABEL.test(label))
    throw sideCallEnvelope('label', 'Side call label is invalid')
  return label
}

/** The content a side call sends; an option out of range is refused, never cut. */
export function sideCallContent(options: Partial<SideCallOptions>): SideCallContent {
  const { output = 'text', system = '' } = options
  if (output !== 'text' && output !== 'json')
    throw sideCallEnvelope('output', 'Side call output must be text or json')
  if (typeof system !== 'string' || system.length > MAX_SYSTEM_CHARS)
    throw sideCallEnvelope('system', 'Side call system prompt must be a string of at most 1 MiB')
  const messages = messagesOf(options.messages)
  const sampling = samplingOf(options.sampling)
  const { payload, bytes } = payloadOf(options.payload)
  return { output, system, messages, sampling, payload, payloadBytes: bytes }
}

/** Refuses an image for a model that does not take one. */
export function checkSideCallImages(record: ModelRecord, messages: RequestBody['messages']): void {
  if (
    !record.input.includes('image') &&
    messages.some((message) => message.content.some((block) => block.type === 'image'))
  )
    throw sideCallEnvelope('image-input', 'Side call target model does not accept images')
}
