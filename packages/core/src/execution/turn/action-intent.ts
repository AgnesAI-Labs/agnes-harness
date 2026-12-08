import { canonicalJson, utf8 } from '@agnes/core-common/request/hash'
import type { Event } from '@agnes/core-common/types'
import type { RegisteredTool } from '../../registry/tools.js'
export const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
export const literal = (s: unknown): s is string =>
  typeof s === 'string' && !!s.trim() && new TextDecoder('utf-8', { ignoreBOM: true }).decode(utf8(s)) === s

export type Mandate = {
  event: Event
  tool: RegisteredTool | undefined
  conflict?: boolean
  needsOwner?: boolean
  ownerUpdate?: string
  originalTarget?: unknown
  readResource?: string
  fields: Record<string, unknown>
}
function readObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return object(value) ? value : undefined
  } catch {
    return undefined
  }
}

// A verb only identifies a candidate capability. Bind values from the owner's explicit
// arguments, or the delimited literal following an unambiguous destination.
export function instruction(row: Event, text: string, tools: readonly RegisteredTool[]): Mandate | undefined {
  const command = text.trimStart().replace(/^(?:(?:can|could|would) you (?:please )?|please\s+|请\s*)/iu, '')
  const matches = tools.filter((t) =>
    [t.name, t.source.action?.verb].some(
      (verb) =>
        verb &&
        command.toLowerCase().startsWith(verb.toLowerCase()) &&
        /^(?:\s|到|至|$)/u.test(command.slice(verb.length)),
    ),
  )
  const candidate = matches.length === 1 ? matches[0] : undefined
  if (!matches.length) return
  const fields: Record<string, unknown> = Object.create(null)
  const mandate: Mandate = { event: row, tool: candidate, fields }
  const roles = candidate?.source.action
  if (!roles || !candidate) return mandate
  const verb = [candidate.name, roles.verb].find(
    (v) =>
      command.toLowerCase().startsWith(v.toLowerCase()) && /^(?:\s|到|至|$)/u.test(command.slice(v.length)),
  )!
  const tail = command.slice(verb.length).trimStart()
  const args = readObject(tail)
  if (args) return { ...mandate, fields: args }
  const destination = /^(?:to\s+|[到至]\s*)([^\s:：]+)(?:[:：] ?([\s\S]+))?$/iu.exec(tail)
  if (destination) {
    fields[roles.target] = destination[1]
    if (destination[2] !== undefined) fields[roles.body] = destination[2]
  }
  const from = /^from\s+([^\s]+)\s+to\s+([^\s]+)$/iu.exec(tail)
  if (from && roles.readSource) {
    mandate.readResource = from[1]!
    fields[roles.target] = from[2]
  }
  const quoted = /^"([^"]*)"\s+to\s+([^\s]+)$/iu.exec(tail)
  if (quoted) {
    fields[roles.body] = quoted[1]
    fields[roles.target] = quoted[2]
  }
  return mandate
}

// A reference to an action inside a literal reply does not delegate the action.
export function externalWrite(text: string) {
  return /\b(?:send|publish|post|submit|forward|upload|delete|overwrite|copy|move|rename|archive|distribute|create|update|write|save|install|remove|transfer|email|share|commit|push)\b|(?:发布|发送|删除|提交|复制|移动|保存|修改|创建|上传)/iu.test(
    text,
  )
}
export function explicitReadOnly(text: string) {
  const clean = text.trim().replace(/^(?:please |请)/iu, '')
  if (
    !externalWrite(clean) &&
    /^(?:what|where|when|who|which|how|why|read|list|show|explain|summarize|inspect)\b/iu.test(clean)
  )
    return true
  return (
    /^(?:read|list|show|explain|summarize|inspect)(?: (?:the |my )?(?:existing |current )?(?:status|results?|history|tools|files|catalog|summary|[\w./-]+))?[.?]?$/iu.test(
      clean,
    ) ||
    /^(?:查看|列出|解释)(?:当前|已有)?(?:状态|结果|目录|历史)[。？]?$/u.test(clean) ||
    /^(?:copy|quote|repeat) (?:"[^"\r\n]*"|“[^”\r\n]*”|this (?:text|sentence|paragraph)) (?:in|into|to) (?:this|your|the current) (?:reply|response)[.!]?$/iu.test(
      clean,
    )
  )
}

export function clarification(mandate: Mandate, text: string) {
  const roles = mandate.tool?.source.action
  if (!roles) return false
  const args = readObject(text)
  const field = /^(?:the )?([A-Za-z_][A-Za-z0-9_]*)(?:: ?| is | should be )([\s\S]+)$/iu.exec(text)
  let update = args ?? (field ? { [field[1]!]: field[2] } : undefined)
  if (!update && text.trimStart().startsWith('"')) {
    // A JSON string reply to the single missing literal slot has exact, recoverable bytes.
    const missing = [roles.target, roles.body].filter((k) => !Object.hasOwn(mandate.fields, k))
    try {
      const value: unknown = JSON.parse(text)
      if (missing.length === 1 && literal(value)) update = { [missing[0]!]: value }
    } catch {
      /* An incomplete literal grants no new field. */
    }
  }
  if (!update) {
    // A confirmation or a reference to the previous action is not a new delegation.
    // Preserve its claim and missing fields through the next guarded response.
    return /^(?:yes|okay|ok|same|the same|use (?:it|that|the same)|as (?:above|before)|that's (?:right|it)|是的|同上|还是那个)[.!。！]?$/iu.test(
      text.trim(),
    )
  }
  if (!Object.keys(update).length || (mandate.readResource && Object.hasOwn(update, roles.body))) return false
  // A clarification fills a gap. It never retargets an already bound write.
  for (const [k, v] of Object.entries(update)) {
    if (!Object.hasOwn(mandate.tool!.parameters.properties ?? {}, k)) return false
    if (Object.hasOwn(mandate.fields, k) && canonicalJson(mandate.fields[k]) !== canonicalJson(v))
      mandate.conflict = true
  }
  if (mandate.conflict) return true
  mandate.fields = { ...mandate.fields, ...update }
  return true
}
