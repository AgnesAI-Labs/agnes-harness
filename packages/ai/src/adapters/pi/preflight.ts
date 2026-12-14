import type { ModelRecord, RequestBody } from '@agnes/protocol'
import { modelImageInputError } from '@agnes/protocol'
import type { WireEvent } from '../../adapter.js'
import { isChatModelId } from '../../chat-model.js'
import type { ManualRoute } from './index.js'
import { AMBIENT_CREDENTIAL_APIS } from './wire.js'

/** What a request must satisfy before its first attempt. Returns the refusal, or the route and model it runs on. */
export function preflight(
  route: string,
  req: RequestBody,
  decl: ManualRoute | undefined,
  hasCredential: () => boolean,
): Extract<WireEvent, { type: 'error' }> | { decl: ManualRoute; record: ModelRecord } {
  const record = decl?.models.find((m) => m.id === req.model)
  if (!decl || !record || !isChatModelId(req.model)) {
    return {
      type: 'error',
      reason: 'error',
      code: 'NO_MODEL',
      message: `route=${route} model=${req.model}`,
      retryable: false,
    }
  }
  // Fail closed on the absence of a credential, not on the absence of a declaration that one was
  // wanted. A route that names no credentialRef and binds nothing is either genuinely keyless —
  // in which case it says so — or a misconfiguration, and the second reading is the dangerous one.
  const keyless = decl.keyless === true && decl.credentialRef === undefined
  // On two apis "keyless" would mean the opposite of what it says — see AMBIENT_CREDENTIAL_APIS.
  // The declaration is refused rather than honoured, because honouring it ships the host's own
  // cloud identity to whatever endpoint the route named.
  if (keyless && AMBIENT_CREDENTIAL_APIS.has(decl.api)) {
    return {
      type: 'error',
      reason: 'error',
      code: 'AUTH',
      message: `route=${route} api=${decl.api} keyless refused: this api authenticates from the host environment`,
      retryable: false,
    }
  }
  if (!keyless && !hasCredential())
    return { type: 'error', reason: 'error', code: 'AUTH', message: `route=${route}`, retryable: false }
  const thinking = req.sampling?.thinking
  const thinkingLevelMap = record.thinkingLevelMap as Record<string, string> | undefined
  const mappedThinking = thinking === undefined ? undefined : thinkingLevelMap?.[thinking]
  if (
    (thinking !== undefined &&
      thinking !== 'off' &&
      (!record.reasoning || !Object.hasOwn(thinkingLevelMap ?? {}, thinking) || !mappedThinking?.trim())) ||
    (thinking === 'off' &&
      record.reasoning &&
      thinkingLevelMap !== undefined &&
      (!Object.hasOwn(thinkingLevelMap, thinking) || !mappedThinking?.trim()))
  ) {
    return {
      type: 'error',
      reason: 'error',
      code: 'FORMAT',
      message: `route=${route} model=${req.model} thinking=${thinking} unsupported`,
      retryable: false,
    }
  }
  const imageError = modelImageInputError(record, req.messages)
  if (imageError)
    return { type: 'error', reason: 'error', code: 'FORMAT', message: imageError, retryable: false }
  return { decl, record }
}
