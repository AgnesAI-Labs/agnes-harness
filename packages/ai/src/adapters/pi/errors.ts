import type { AiErrorCode, ModelRetryAttempt } from '@agnes/protocol'
import { type AssistantMessage, isContextOverflow } from '@earendil-works/pi-ai'

import { diagnosticStatus, permanentClientError, streamDisconnect } from '../../retry.js'

export type Classified = { code: AiErrorCode; message: string; retryable: boolean; retryAfterMs?: number }

const QUOTA_TEXT =
  /insufficient[_ ](?:user[_ ])?(?:credit|quota|balance)|quota[_ ]exceeded|exceeded your current quota|额度不足|余额不足/i
/**
 * Quota words that describe a throttle: a per-minute limit (Gemini, Vertex: "Quota exceeded for
 * metric … Please retry in 41s"), an allocated rate (DashScope: "Allocated quota exceeded") or a
 * rate limit. Both lookaheads must hold, anywhere in the text.
 */
const THROTTLED_QUOTA =
  /^(?=[\s\S]*(?:quota|额度))(?=[\s\S]*(?:retry (?:in|after)|retry-after|per[ _-]?minute|throttl|allocated quota|rate[ _-]?limit))/i

// Capture a denial with the diagnostic it qualifies. Keep scanning for a separate affirmative cause.
const diagnosticNegation =
  /\b(?:no(?:\s+(?:evidence|sign|indication|record|trace)\s+of)?|not(?:\s+(?:an?|any|caused\s+by|due\s+to))?|without(?:\s+(?:an?|any))?|never(?:\s+(?:had|encountered|triggered))?)\s+(?:(?:an?|any)\s+)?|(?:没有|并无|毫无|无|未发生|未发现|不存在|并非)(?:任何)?/iu

function scopedDiagnostics(...patterns: RegExp[]): RegExp {
  const alternatives = patterns.map((pattern) => pattern.source).join('|')
  return new RegExp(`(?<negated>${diagnosticNegation.source})?(?:${alternatives})`, 'giu')
}

function hasAffirmedDiagnostic(text: string, pattern: RegExp): boolean {
  for (const match of text.matchAll(pattern)) {
    if (!match.groups?.negated) return true
  }
  return false
}

// A structured message can include token counts, recommendations and provider limitations as well as causes.
const structuredAuthDiagnostics = scopedDiagnostics(
  // Transport status must be identified as such. A window size can contain the same digits.
  /\b(?:HTTP\s+|status(?:[ _-]?code)?(?:\s*[:=]\s*|\s+))(?:401|403)\b/iu,
  /(?:^|[.!?;(\n])\s*(?:401|403)\s*[:,-]?\s+(?:unauthori[sz]ed|forbidden|(?:permission|access)\s+denied|insufficient\s+(?:privileges?|permissions?)|invalid\s+(?:credentials?|api[ _-]?key)|auth\w*)\b/iu,
  // Credential failures need a credential and an explicit failure or missing-value diagnostic.
  /\b(?:invalid|incorrect|expired|revoked|missing|bad|malformed|unauthori[sz]ed|forbidden)\s+(?:api[ _-]?key|credentials?|(?:(?:auth(?:entication)?|access|bearer)[ _-])?token(?![ _-](?:count|limit|budget|reduction|length)\b))\b/iu,
  /\b(?:api[ _-]?key|credentials?|(?:auth(?:entication)?|access|bearer)[ _-]token)\s+(?:(?:is|was|are|were)\s+)?(?:invalid|incorrect|expired|revoked|missing|required|not (?:provided|found|valid|set|configured|available))\b/iu,
  /\bno (?:api[ _-]?key|credentials?)\b(?:\s+(?:(?:was|were|is|are)\s+)?(?:provided|found|configured|supplied|specified|given|set|available)\b|(?=\s*(?:$|[.,;:!?\n])))/iu,
  // A denial must name access, its subject, or stand as a diagnostic clause.
  /\b(?:auth(?:entication|ori[sz]ation)? (?:failed|failure|error|required|denied|rejected)|(?:permission|access) (?:denied|forbidden|revoked|rejected))\b/iu,
  /\b(?:access|request|caller|user|client|account|key|token|you)\s+(?:is|are|was|were)\s+(?:forbidden|unauthori[sz]ed)\b/iu,
  /(?:^|[.!?;:\n])\s*(?:forbidden|unauthori[sz]ed)(?=\s*(?:$|[.!?;:\n])|\s+(?:access|request|action|operation|error)\b)/iu,
)

function isStructuredAuthDiagnostic(message: string): boolean {
  return hasAffirmedDiagnostic(message, structuredAuthDiagnostics)
}

const parameterDiagnostic =
  /(?:^|[.!?,;:(\n]\s*|\b(?:because of|due to|caused by|provided|but|and)\s+)(?:(?:an?|the)\s+)?(?:(?:HTTP\s+)?\d{3}\s+)?(?:(?:unsupported|unknown|invalid|unrecogni[sz]ed|missing required) (?:request )?(?:parameter|argument)\b|invalid value for (?:parameter\b|argument\b|['"][^'"\n]+['"]))/iu

// Constrain the diagnostic to a parameter subject and a type, lower bound or allowed value.
// Advice about reducing an upper bound is compatible with a context-window failure.
const parameterSubject =
  /^(?:the\s+)?(?:(?:parameter|argument|field)\s+['"`]?[a-z_][a-z0-9_.-]*['"`]?|['"`]?[a-z_][a-z0-9_.-]*['"`]?\s+(?:parameter|argument|field)|['"`]?(?:max_tokens|max_completion_tokens|max_output_tokens|temperature|top_p|top_k|frequency_penalty|presence_penalty|seed|n|stop|tools|tool_choice|response_format|model)['"`]?)\s+/iu
const invalidValue =
  /^(?:(?:must|should|needs to|has to)\s+be\s+(?:an?\s+)?(?:positive|non[- ]negative|valid|finite|non[- ]empty|integer|number|float|boolean|string|array|object|greater than|at least|between|one of|>=?\s*\d+)|(?:cannot|can't|must not)\s+be\s+(?:negative|zero|empty|null|blank)|is\s+not\s+(?:an?\s+)?(?:valid|positive|integer|number|float|boolean|string|array|object))\b/iu
const expectedParameterType =
  /^expected\s+(?:an?\s+)?(?:positive|non[- ]negative|valid|integer|number|float|boolean|string|array|object)\b[^.!?\n]*\bfor\s+(?:parameter|argument|field|['"`]?[a-z_][a-z0-9_.-]*['"`]?)/iu

const requestPrefixes =
  /^(?:(?:(?:invalid|bad)[ _-]request|(?:validation|request|input)[ _-]error|error|details?)\s*:\s*)+/iu

function parameterConstraint(clause: string): boolean {
  const diagnostic = clause.replace(requestPrefixes, '')
  const subject = parameterSubject.exec(diagnostic)
  return (
    (subject !== null && invalidValue.test(diagnostic.slice(subject[0].length))) ||
    expectedParameterType.test(diagnostic)
  )
}

const malformedPacket =
  /unexpected token|unexpected end of json|(?:invalid|not valid) json|malformed|parse error|syntaxerror|(?:expected|unterminated)[^\n]{0,160}\bin json\b/i

/**
 * Failure text to a code and a verdict on asking again, in order. The order is the meaning: an
 * authentication failure whose text also mentions a 500 is an authentication failure, and reading it
 * the other way would retry a request that can never succeed. That 500 is a number quoted in the
 * text; a 5xx response status is read before this table (see `classifyPiError`).
 */
const TABLE: Array<[Pick<RegExp, 'test'>, AiErrorCode, boolean]> = [
  // An account out of quota is read from its words before its status: gateways answer it with 403
  // (llm.sg: "用户额度不足") or 429 (OpenAI: "You exceeded your current quota"), and calling it a
  // rejected key or a busy server sends the reader to the wrong fix or retries a request that
  // cannot succeed until someone tops the account up. A throttle worded as quota is not that: it
  // clears in seconds, so it stays a retryable rate limit and is read first.
  [THROTTLED_QUOTA, 'RATE_LIMIT', true],
  [QUOTA_TEXT, 'QUOTA', false],
  // `no api key` is the wire library refusing to send an unauthenticated request at all, which is a
  // route that was never going to work rather than a moment when the far end was busy. It used to
  // land in the unclassified bucket and be retried under backoff.
  [{ test: isStructuredAuthDiagnostic }, 'AUTH', false],
  // Raw SDK errors can consist solely of a status or an informal missing-key/access label.
  [/\b(?:401|403|forbidden|unauthori[sz]ed|no api[ _-]?key)\b/iu, 'AUTH', false],
  [
    /\bbad[ _-]request\b|\binvalid_request_error\b|\bcontent_refusal\b|\bcontent_policy_violation\b/iu,
    'FORMAT',
    false,
  ],
  [/\b429\b|rate limit/i, 'RATE_LIMIT', true],
  [/\b402\b/, 'QUOTA', false],
  [/\b408\b|timed? ?out|ETIMEDOUT|deadline/i, 'TIMEOUT', true],
  [streamDisconnect, 'TRANSPORT', true],
  [/stream ended without finish_reason/i, 'TRANSPORT', true],
  [/overloaded|at capacity/i, 'TRANSPORT', true],
  [/\b404\b.*model|model .*not (found|exist)|unknown model/i, 'NO_MODEL', false],
  [malformedPacket, 'FORMAT', false],
  [/\b5\d{2}\b|ECONN|EAI_AGAIN|socket hang up/i, 'TRANSPORT', true],
]

/**
 * What kind of failure this was, and whether asking again could help.
 *
 * Inspect the entire bounded cause tree of a 400 before accepting refusal or context overflow.
 * Conflicting and incomplete diagnostics are permanent failures. For other responses check for
 * context overflow, the transport status and the text table in order. A gateway answering 520
 * with an HTML page can make the wire library report a JSON parse error, which by itself
 * describes only the damaged packet. A 5xx is the far end failing, so it is a
 * retryable TRANSPORT whatever the body said. HTTP 408 carries its own timeout verdict. Other client
 * refusals stay permanent, even if the SDK reported only a body read or JSON parse error. `status` is the response status the wire layer recorded,
 * never a number guessed out of the text.
 *
 * The fallback is deliberately not retryable. A failure nobody recognised is as likely to be a
 * permanent misconfiguration as a blip, and retrying one of those spends the whole budget on a
 * request that cannot succeed; a blip that is reported once instead of three times costs a turn.
 *
 * `contextWindow` comes from the catalogue record for the model the request actually went to. It is
 * what separates an overflow a provider spelled out - which the patterns catch on their own - from
 * one it never mentioned, where the only signal is that the input filled the declared window.
 */
export function classifyPiError(
  msg: AssistantMessage,
  contextWindow?: number,
  status?: number,
  observed?: BadRequestBody,
  contentSeen = false,
): Classified {
  if (msg.stopReason === 'aborted') return { code: 'ABORTED', message: 'aborted', retryable: false }
  const text = msg.errorMessage ?? ''
  const badRequest = (status ?? diagnosticStatus(text)) === 400
  if (badRequest) {
    if (observed === 'conflict') return invalidBadRequest
    const diagnostic = badRequestText(msg, status === 400)
    const body = diagnostic ? inspectBadRequestBody(msg, diagnostic) : 'conflict'
    if (observed !== undefined && observed !== body) return invalidBadRequest
    if (body === 'overflow') return { code: 'OVERFLOW', message: 'status=400', retryable: false }
    if (body === 'refusal') return { code: 'FORMAT', message: 'status=400 content_refusal', retryable: false }
    if (body === 'conflict') return invalidBadRequest
  } else if (status !== 408 && isContextOverflow(msg, contextWindow))
    return { code: 'OVERFLOW', message: redact(text), retryable: false }
  return classifyWireText(text, status, contentSeen)
}

export function classifyPiException(error: unknown, status: number | undefined, contentSeen: boolean) {
  const text = error instanceof Error ? error.message : ''
  // V8 can throw a SyntaxError without including its name or "JSON" in the message.
  const classified = classifyWireText(text, status, contentSeen, error instanceof SyntaxError)
  return { ...classified, message: status === undefined ? 'stream failure' : `status=${status}` }
}

function classifyWireText(
  text: string,
  status: number | undefined,
  contentSeen: boolean,
  syntaxError = false,
): Classified {
  const reportedStatus = status ?? diagnosticStatus(text)
  const permanent = permanentClientError(reportedStatus)
  const badRequest = reportedStatus === 400
  if (status === 408) return { code: 'TIMEOUT', message: 'status=408', retryable: true }
  if (status !== undefined && status >= 500)
    return { code: 'TRANSPORT', message: redact(text), retryable: true }
  // Some SDKs return the body without a status prefix. Keep quota-specific handling for a real 429.
  const diagnostic = status === 429 ? `429 ${text}` : text
  for (const [re, code, retryable] of TABLE) {
    if (re.test(diagnostic) || (re === malformedPacket && syntaxError)) {
      if (badRequest && retryable) return invalidBadRequest
      const note = code === 'QUOTA' ? quotaNote(text) : undefined
      const message = note ? `${redact(diagnostic)} note=${JSON.stringify(note)}` : redact(diagnostic)
      // The public provider guard treats FORMAT as a permanent contract error. A damaged
      // packet on an otherwise valid response is a transport interruption.
      if (re === malformedPacket && !permanent && (status === undefined || status === 200))
        return { code: 'TRANSPORT', message, retryable: true }
      const c: Classified = { code, message, retryable: retryable && !permanent }
      const retryAfter = code === 'RATE_LIMIT' ? statedRetryAfterMs(text) : undefined
      if (retryAfter !== undefined) c.retryAfterMs = retryAfter
      return c
    }
  }
  if (badRequest) return invalidBadRequest
  if (permanent) return { code: 'FORMAT', message: redact(text), retryable: false }
  return { code: 'TRANSPORT', message: redact(text), retryable: contentSeen }
}

const refusalCode =
  /^(?:content_filter(?:ed)?|content_refusal|content_policy_violation|responsibleaipolicyviolation)$/iu
const wrapperCode = /^(?:BadRequest|bad_request|invalid_request_error)$/iu

export const invalidBadRequest = Object.freeze({
  code: 'FORMAT',
  message: 'status=400',
  retryable: false,
} as const)
export const badRequestMaxBytes = 32_768
export type BadRequestBody = 'refusal' | 'overflow' | 'conflict' | 'ordinary'

// pi-ai gives these three inference transports a route-specific diagnostic label.
function badRequestPrefix(msg: AssistantMessage): string | undefined {
  switch (msg.api) {
    case 'azure-openai-responses':
      return 'Azure OpenAI API error (400):'
    case 'openai-responses':
      return `${msg.provider === 'openai' ? 'OpenAI' : msg.provider} API error (400):`
    case 'mistral-conversations':
      return 'Mistral API error (400):'
    default:
      return undefined
  }
}

function badRequestText(msg: AssistantMessage, verified: boolean): string | undefined {
  let body = msg.errorMessage ?? ''
  if (
    body.length > badRequestMaxBytes ||
    Buffer.byteLength(body) > badRequestMaxBytes ||
    /\[truncated \d+ chars\]\s*$/u.test(body)
  )
    return undefined
  body = body.trim()
  if (verified) {
    const prefix = badRequestPrefix(msg)
    if (prefix && body.startsWith(prefix)) body = body.slice(prefix.length).trim()
    if (msg.api === 'bedrock-converse-stream') body = body.replace(/^Validation error: (?=400\b)/u, '')
    // pi-messages may collapse a structured error to its message and code. Only unpack a whole body.
    if (msg.api === 'pi-messages' && body.startsWith('400 Bad Request: ')) {
      body = body.slice('400 Bad Request: '.length)
      if (!body.startsWith('{')) return undefined
    }
  }
  if (/^[1-5]\d{2}\b/u.test(body) && !/^400\b/u.test(body)) return undefined
  return body.replace(/^400\b[:\s]*/u, '').trim()
}

const specificError = /argument|param|auth|credential|forbidden|permission|model.?not.?found|configuration/iu
const qwenLength =
  /^(?:invalid parameter:\s*)?range of input length should be \[\s*\d+\s*,\s*\d+\s*\][.!]?$/iu

// A window error code may stand alone. An accompanying message must corroborate its meaning.
const lengthDiagnostic =
  /\b(?:context[ _-](?:length|window|limit|size)|input[ _-](?:length|tokens?)|output[ _-]tokens?|prompt(?:[ _-](?:length|limit|capacity|size)| (?:is )?too (?:long|large))|too many tokens|max(?:imum)?[ _-]?(?:context|length)|maximum tokens|tokens(?=\s*[:=]\s*\d)|(?:reduce|fewer|excess|requested|remaining) tokens|token[- ](?:limit|count|reduction)|\d[\d,]*[- ]tokens?)\b/iu
const windowSubject =
  /\b(?:prompt|input|context|messages?|conversation|payload|tokens?(?:\s+count)?|request\s+(?:size|length))\b/iu
const windowObject =
  /\b(?:context|tokens?|input|prompt|window|max(?:imum)?[ _-]?(?:length|tokens?|context|window)|(?:character|byte)\s+limit)\b/iu
const exceeds = /\bexceed(?:s|ed)?\b/iu

function exceedsWindow(clause: string): boolean {
  const predicate =
    /\b(?:exceed(?:s|ed)?|(?:is|was)\s+(?:above|over|beyond|larger than|greater than)|too (?:long|large))\b/iu.exec(
      clause,
    )
  if (!predicate) return false
  const hasWindowSubject = windowSubject.test(clause.slice(0, predicate.index))
  if (/^too /iu.test(predicate[0])) return hasWindowSubject
  const object = clause.slice(predicate.index + predicate[0].length)
  return (
    windowObject.test(object) ||
    (hasWindowSubject && /\b(?:limit|length|window|size|capacity|tokens?)\b/iu.test(object))
  )
}

const truncation = /\btruncat(?:e[ds]?|ing|ion)\b/iu
const truncationTarget = /\b(?:auto(?:matic(?:ally)?)?|prompt|input|context|messages?)\b/iu
const serializedData =
  /\b(?:response\s+(?:body|stream)|request\s+body|json|body|payload|response|stream|brace|bracket|syntax)\b/iu
const serializedDiagnostic = scopedDiagnostics(serializedData)
const truncationDiagnostic = scopedDiagnostics(truncation)

const clauseBoundary = /[.!?](?=\s|$)|[;(\n。！？；，]|,(?!\d)|\b(?:but|however|whereas)\b/iu

// Keep the truncation predicate with its main subject. Other diagnostics still inspect the original text.
function truncationCause(message: string): 'serialized' | 'window' | undefined {
  if (!truncation.test(message)) return
  const aside = /\([^()]*\)|,\s*(?:including|such as|excluding|e\.g\.|i\.e\.)\s+[^,;.!?\n]*,/giu
  const qualifiers: string[] = []
  const main = message.replace(aside, (part) => {
    qualifiers.push(part)
    return ' '
  })
  const subjects = main.split(clauseBoundary).map((clause) => {
    const [subject = '', ...tails] = clause.split(
      /\s+(?:to\s+(?:leave|make|allow|preserve|keep|fit|accommodate)\b|in\s+order\s+to\b|when\b|while\b|if\b)/iu,
    )
    qualifiers.push(...tails)
    return subject
  })
  // A qualifier can report a separate transport failure. Only the main clause establishes window recovery.
  const truncated = (part: string) => hasAffirmedDiagnostic(part, truncationDiagnostic)
  if (
    [...subjects, ...qualifiers].some(
      (part) => truncated(part) && hasAffirmedDiagnostic(part, serializedDiagnostic),
    )
  )
    return 'serialized'
  if (subjects.some((part) => truncated(part) && truncationTarget.test(part) && !serializedData.test(part)))
    return 'window'
}

const chineseWindowDiagnostic =
  /输入长度|上下文(?:窗口|长度|限制)|(?:超过|超出)[^。！？\n]*(?:上下文|窗口|输入长度|最大长度|长度限制|模型容量|tokens?)|缩短输入|(?:自动|输入|提示词|上下文|消息)(?:已经|已|将)?被?截断|截断(?:了)?(?:输入|提示词|上下文|消息)/iu
const tokenBudgetDiagnostic =
  /\b(?:(?:reduce|decrease|lower|adjust)\s+(?:(?:the|your|our|its|this|that|an?)\s+)?max_(?:(?:completion|output)_)?tokens\b|max_(?:(?:completion|output)_)?tokens(?:\s*[:=]\s*|(?:\s+(?:parameter|argument|field))?\s+(?:must|should|needs to|has to)\s+be\s+(?:at most|no greater than|less than(?: or equal to)?|<=?)\s*)\d+)/iu

// A second, affirmative failure can be reported as another sentence of the same SDK message.
const failureStatement =
  /^(?:(?!(?:no|not|without|never|avoid|prevent)\b)[\w-]+\s+)*(?:error|failure|unavailable|suspended)$/iu

// Token units can describe either an account allowance or the current model input.
const windowBudget =
  /\b(?:prompt|input|output|context|model)(?:['’]s|\s+(?:has\s+)?exceed(?:s|ed)?(?:\s+(?:its|the|their))?)?\s+(?:token\s+)?(?:budget|usage)\s+limits?\b/giu
const usageLimit = scopedDiagnostics(/\b(?:token\s+)?usage\s+limits?\b/)
const conflictingCauses = scopedDiagnostics(
  QUOTA_TEXT,
  /\b(?:account|org(?:anization)?|workspace|billing)(?:['’]s)?\s+(?:(?:has\s+)?exceed(?:s|ed)?\s+(?:(?:its|the)\s+)?)?(?:(?:token|usage|spending|budget)\s+)*(?:limits?|quota|budget)\b/,
  /\b(?:monthly|daily|weekly|annual|yearly)\s+(?:account\s+)?(?:token\s+)?(?:(?:usage|budget|spending)\s+)?limits?\b/,
  /\b(?:(?:spending|credit|billing|cost|concurrency)\s+limits?|(?:concurrent|parallel)\s+requests?|too\s+many\s+requests)\b/,
  /\b(?:(?:malformed|invalid)\s+json(?:\s+(?:syntax|parse|decoding|deseriali[sz]ation)\s+error)?|json\s+(?:syntax|parse|decoding|deseriali[sz]ation)\s+error|parse\s+error|unexpected\s+token|unexpected\s+end\s+of\s+json(?:\s+input)?|unterminated\s+string\s+in\s+json|failed\s+to\s+parse\s+json)\b/,
  /信用(?:上限|额度)|请充值|欠费|账户(?:已|被)?(?:暂停|冻结|停用|禁用)|账单(?:异常|逾期|欠费|未支付|未结清|错误|失败|问题|已暂停|被暂停|冻结)/,
  /\b(?:(?:billing\s+)?account\s+(?:(?:is|has\s+been)\s+)?suspended|billing\s+(?:error|failure|issue|suspended)|payment\s+required)\b/,
  /\b(?:(?:service|server|upstream|gateway|model(?:\s+capacity)?|endpoint)\s+(?:is\s+)?(?:temporarily\s+)?(?:unavailable|overloaded|at\s+capacity)|temporarily\s+unavailable|rate\s+limit\s+exceeded|timed?\s*out|ETIMEDOUT)\b/,
  /\b(?:unknown\s+model|model\b(?:(?!\b(?:model|but|and)\b)[^,!?;\n])*\bnot\s+(?:be\s+)?(?:found|exist))\b/,
)

function conflictingCauseDiagnostic(clause: string): boolean {
  return (
    hasAffirmedDiagnostic(clause, conflictingCauses) ||
    hasAffirmedDiagnostic(clause.replace(windowBudget, ' '), usageLimit)
  )
}

function describesWindow(text: string): boolean {
  return (
    lengthDiagnostic.test(text) ||
    exceedsWindow(text) ||
    text.search(windowBudget) >= 0 ||
    chineseWindowDiagnostic.test(text) ||
    tokenBudgetDiagnostic.test(text)
  )
}

export function inspectBadRequestBody(msg: AssistantMessage, body: string): BadRequestBody {
  if (!body) return 'conflict'
  const overflow = (diagnostic: string) => isContextOverflow({ ...msg, errorMessage: diagnostic })
  if (!body.startsWith('{') && !body.startsWith('[')) {
    // An unrecognized envelope or damaged SDK body cannot establish a single cause.
    if (/[{}]|\(\d{3}\):|^[\w .-]*API error\b/iu.test(body)) return 'conflict'
    if (refusalCode.test(body) || rejectedByFilter(body)) return 'refusal'
    return overflow(body) || (msg.provider === 'cerebras' && overflow('400 ' + body))
      ? 'overflow'
      : 'ordinary'
  }
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return 'conflict'
  }

  // Every branch contributes conflicting evidence. Only the error and its causes can authorize recovery.
  let remaining = 64
  const reasons = new Set<'refusal' | 'overflow' | 'other'>()
  function inspect(node: unknown, depth: number): BadRequestBody {
    if (--remaining < 0 || depth > 8 || Array.isArray(node)) return 'conflict'
    if (!node || typeof node !== 'object') return 'ordinary'
    const row = node as Record<string, unknown>
    for (const status of [row.status, row.statusCode, row.status_code]) {
      if (status != null && status !== 400 && status !== '400') return 'conflict'
    }
    const message = typeof row.message === 'string' ? row.message.trim() : ''
    const isEnvelope =
      row.type === 'error' && row.error !== null && typeof row.error === 'object' && !Array.isArray(row.error)
    const codes = [
      row.code,
      isEnvelope ? undefined : row.type,
      row.reason,
      row.errorCode,
      row.error_code,
    ].filter((x) => x != null)
    let result: BadRequestBody = 'ordinary'
    const qwenOverflow = row.code === 'invalid_parameter_error' && qwenLength.test(message)
    const clauses = message.split(clauseBoundary).map((part) => part.trim())
    const truncated = truncationCause(message)
    if (
      truncated === 'serialized' ||
      clauses.some(isStructuredAuthDiagnostic) ||
      clauses.some(conflictingCauseDiagnostic) ||
      (!qwenOverflow && (parameterDiagnostic.test(message) || clauses.some(parameterConstraint)))
    )
      reasons.add('other')
    // The SDK also accepts a bare "exceeds the limit of N". In a structured error,
    // that phrase needs an input subject or window object in the same clause.
    const messageOverflows =
      overflow(message) &&
      (!exceeds.test(message) ||
        clauses.some((clause) => overflow(clause) && (!exceeds.test(clause) || describesWindow(clause))))
    if (messageOverflows) {
      reasons.add('overflow')
      result = 'overflow'
    }
    if (rejectedByFilter(message)) {
      reasons.add('refusal')
      if (!codes.length) result = 'refusal'
    }
    for (const field of [row.param, row.parameter, row.field]) {
      if (field == null) continue
      if (
        (row.code !== 'context_length_exceeded' && !qwenOverflow) ||
        typeof field !== 'string' ||
        !['messages', 'prompt', 'input', 'max_tokens'].includes(field)
      )
        return 'conflict'
    }
    for (const code of codes) {
      if (typeof code !== 'string') return 'conflict'
      if (wrapperCode.test(code)) continue
      if (refusalCode.test(code)) {
        reasons.add('refusal')
        result = 'refusal'
      } else if (
        code === 'context_length_exceeded' ||
        code === 'model_context_window_exceeded' ||
        code === 'request_too_large'
      ) {
        if (
          (row.message !== undefined && typeof row.message !== 'string') ||
          (message &&
            !messageOverflows &&
            !qwenLength.test(message) &&
            truncated !== 'window' &&
            !clauses.some(describesWindow)) ||
          clauses.some(
            (clause) =>
              failureStatement.test(clause) &&
              !describesWindow(clause) &&
              truncationCause(clause) !== 'window' &&
              !overflow(clause),
          )
        )
          reasons.add('other')
        reasons.add('overflow')
        result = 'overflow'
      } else if (
        !(code === 'invalid_parameter_error' && qwenLength.test(message)) &&
        !(code === '1261' && result === 'overflow')
      ) {
        if (specificError.test(code)) return 'conflict'
        reasons.add('other')
      }
    }
    for (const [key, child] of Object.entries(row)) {
      const isCause = /^(?:errors?|inner_?error|causes?|details?)$/iu.test(key)
      if (child == null || (!isCause && typeof child !== 'object')) continue
      const children = Array.isArray(child) ? child : [child]
      if (children.length > remaining) return 'conflict'
      for (const entry of children) {
        if (!isCause && (entry == null || typeof entry !== 'object')) continue
        const nested = inspect(entry, depth + 1)
        if (nested === 'conflict') return nested
        if (!isCause) continue
        if (nested === 'ordinary') reasons.add('other')
        else result = nested
      }
    }
    return result
  }
  const result = inspect(value, 0)
  return reasons.size > 1 ? 'conflict' : result
}

function rejectedByFilter(text: string) {
  return /^(?:the |this )?(?:request|prompt|content|response) (?:was |has been |is )?(?:blocked|rejected|filtered|refused) (?:by|due to|because of|for violating) (?:the |our |provider's )?(?:content (?:filter(?:ing)?|policy)|safety policy)[.!]?$/iu.test(
    text,
  )
}

/** What the far end asked us to wait ("retry-after: 7", "retry in 41.5s"), when present. */
export function statedRetryAfterMs(text: string): number | undefined {
  const m = /retry(?:[- ]after:?| in)\s*(\d+(?:\.\d+)?)/i.exec(text)
  return m ? Math.ceil(Number(m[1]) * 1000) : undefined
}

/**
 * Provider error text is written by the far end and routinely quotes the request - a URL, a prompt
 * fragment, sometimes the key itself - and these messages are going into an event that is stored
 * and displayed. So nothing is forwarded: the text is replaced by the two facts that are useful for
 * diagnosis and safe to keep, a status code and a request id, both matched out of the original
 * rather than copied through.
 */
export function redact(text: string): string {
  const status = /\b([1-5]\d{2})\b/.exec(text)?.[1]
  const body = gatewayError(text)
  const message = body ? (body.message ?? '') : text
  const reqId =
    body?.requestId ??
    REQUEST_ID_LABEL.exec(message)?.[1] ??
    /\breq[_-][A-Za-z0-9_-]{6,124}(?![A-Za-z0-9_-])|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/.exec(
      message,
    )?.[0]
  return [status ? `status=${status}` : 'status=?', reqId ? `requestId=${reqId}` : '']
    .filter(Boolean)
    .join(' ')
}

/** New API style gateways (Agnes, llm.sg) append "(request id: 2026…)" to their messages. */
const REQUEST_ID_LABEL = /\brequest id:\s*((?!(?:sk|pk|rk)-)[a-z0-9_-]{6,128})(?![a-z0-9_-])/iu
const REQUEST_ID = /^(?!(?:sk|pk|rk)-)[a-z0-9_-]{6,128}$/iu
const STATUS_PREFIX = /^\s*(?:(?:error:?|HTTP)\s*)?([1-5]\d{2})\b[\s:]*/i
const REQUEST_ID_NOTE = /\s*[(（]\s*request id:[^)）]*[)）]/gi
/** Anything that could be key material, a bearer value or a URL carrying parameters. */
const SECRETISH =
  /\b(?:sk|pk|rk)-[A-Za-z0-9]{6,}|bearer\s+\S+|api[_ -]?key\s*[:=]|[A-Za-z0-9_-]{24,}|https?:\/\/\S*[?=&]/i
const NOTE_MAX = 160

/**
 * A quota refusal is the far end's own account message, such as "用户额度不足，剩余额度: ＄0", and
 * the reader needs those words to know what to fix. It is written by the gateway about the account
 * rather than echoed from the request, so it is kept once it is short and carries nothing shaped like
 * a credential; otherwise it is dropped. Every other failure stays reduced to its status and id.
 */
export function quotaNote(text: string): string | undefined {
  const body = text.replace(STATUS_PREFIX, '')
  const note = (gatewayError(body)?.message ?? body).replace(REQUEST_ID_NOTE, '').replace(/\s+/g, ' ').trim()
  if (!note || note.length > NOTE_MAX || SECRETISH.test(note)) return undefined
  return note
}

const PRIVATE_RETRY_TEXT =
  /[{}[\]<>/@"\x60]|(?:^|[^a-z])(?:prompt|input|authorization|password|secret|cookie|token|key|email)(?:[^a-z]|$)|密钥|密码|提示词|输入内容/iu

// Only echo a flat error or its standard wrapper. Check decoded values before retaining the SDK text.
function safeErrorJson(body: string): boolean {
  if (!body.startsWith('{') || body.length > 4000) return false
  let fields = 0
  function allowed(value: unknown, root: boolean): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    return Object.entries(value).every(([key, entry]) => {
      fields++
      if (root && key === 'error') return allowed(entry, false)
      if (key === 'param') return entry === null || entry === ''
      if (key === 'code' && (entry === null || typeof entry === 'number')) return true
      if (typeof entry !== 'string') return false
      if (key === 'code' || key === 'type') return /^[\w.-]*$/u.test(entry) && !SECRETISH.test(entry)
      if (/^request[_-]?id$/iu.test(key)) return REQUEST_ID.test(entry)
      if (key !== 'message') return false
      const text = entry.replace(/[(（]request id:\s*(?!(?:sk|pk|rk)-)[a-z0-9_-]{6,128}[)）]/giu, '')
      return !SECRETISH.test(text) && !PRIVATE_RETRY_TEXT.test(text)
    })
  }
  try {
    // JSON.parse keeps only the last value of a duplicate key. The original text would expose both.
    return (
      allowed(JSON.parse(body), true) &&
      body.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length === fields + 1
    )
  } catch {
    return false
  }
}

export function retryErrorDetails(
  text: string | undefined,
  code: AiErrorCode,
): Pick<ModelRetryAttempt, 'message' | 'status'> {
  if (!text) return {}
  const prefix = STATUS_PREFIX.exec(text)
  const body = text.slice(prefix?.[0].length).trim()
  const message = safeErrorJson(body) ? body : code === 'RATE_LIMIT' ? rateLimitNote(text) : undefined
  return {
    ...(prefix && Number(prefix[1]) >= 400 ? { status: Number(prefix[1]) } : {}),
    ...(message ? { message } : {}),
  }
}

function rateLimitNote(text: string): string | undefined {
  const note = quotaNote(text)
  if (!note || PRIVATE_RETRY_TEXT.test(note)) return undefined
  const english =
    /^(?:you(?:['’]ve| have) reached the (?:api )?rate limit|(?:api )?rate limit (?:exceeded|reached)|too many requests[,.])/iu
  const chinese = /^(?:请求(?:过于频繁|频率超限)|[您你]?已达到.{0,24}(?:速率限制|请求频率限制))/u
  return english.test(note) || chinese.test(note) ? note : undefined
}

/** Read only the gateway's envelope and error fields, never arbitrary nested metadata. */
function gatewayError(body: string) {
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    type Fields = { message?: unknown; request_id?: unknown; requestId?: unknown; 'request-id'?: unknown }
    const parsed = JSON.parse(body.slice(start, end + 1)) as Fields & { error?: Fields }
    const message = parsed.error?.message ?? parsed.message
    const id = (row?: Fields) => row?.request_id ?? row?.requestId ?? row?.['request-id']
    const requestId = id(parsed) ?? id(parsed.error)
    return {
      message: typeof message === 'string' ? message : undefined,
      requestId: typeof requestId === 'string' && REQUEST_ID.test(requestId) ? requestId : undefined,
    }
  } catch {
    return undefined
  }
}
