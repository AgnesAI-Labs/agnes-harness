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

const commandText = (text: string) =>
  text.trimStart().replace(/^(?:(?:can|could|would) you (?:please )?|please\s+|请\s*)/iu, '')

function leadingVerb(tool: RegisteredTool, command: string) {
  return [tool.name, tool.source.action?.verb].find(
    (verb) =>
      verb &&
      command.toLowerCase().startsWith(verb.toLowerCase()) &&
      /^(?:\s|到|至|$)/u.test(command.slice(verb.length)),
  )
}

// A verb only identifies a candidate capability. Bind values from the owner's explicit
// arguments, or the delimited literal following an unambiguous destination.
export function instruction(row: Event, text: string, tools: readonly RegisteredTool[]): Mandate | undefined {
  const command = commandText(text)
  const matches = tools.filter((tool) => leadingVerb(tool, command))
  const candidate = matches.length === 1 ? matches[0] : undefined
  if (!matches.length) return
  const fields: Record<string, unknown> = Object.create(null)
  const mandate: Mandate = { event: row, tool: candidate, fields }
  const roles = candidate?.source.action
  if (!roles || !candidate) return mandate
  const verb = leadingVerb(candidate, command)!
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

function outsideReply(clause: string) {
  const destination = /\b(?:into|onto)\s+(.+)|\bto\s+((?:the|a|an|our|my|their)\s+.+|[./#@]\S*)/iu.exec(
    clause,
  )
  const target = destination?.[1] ?? destination?.[2]
  return !!target && !/^(?:(?:this|your|the current)\s+)?(?:reply|response)$/iu.test(target)
}

const chineseWords = new Intl.Segmenter('zh', { granularity: 'word' })
const chineseConnectors = new Set(['并', '并且', '然后', '之后', '后'])

function separateChineseClauses(text: string) {
  if (!/[并后]/u.test(text)) return text
  return Array.from(chineseWords.segment(text), ({ segment, index }) => {
    // ICU also reads 并发 as one word in 查看目录并发邮件. After an object, keep
    // the possible second instruction; after a read verb it can name the subject.
    if (
      (segment === '并发' || segment === '并行') &&
      !/(?:查看|列出|解释|总结|的|高|和|与|及|或)\s*$/u.test(text.slice(0, index))
    )
      return '\n' + segment.slice(1)
    return chineseConnectors.has(segment) ? '\n' : segment
  }).join('')
}

function instructionClauses(text: string) {
  const clean = text.trim().replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/gu, '"literal"')
  return separateChineseClauses(clean)
    .split(/(?:[.!?]+(?:\s+|$)|[,;。！？，；、]+|接着|同时|再|\n+|\b(?:and then|then|and please)\b)/iu)
    .filter((c) => c.trim())
}

// A positive read releases a prior delegation. Independent conversation does not need
// to match this grammar to stream when there is no delegation.
export function explicitReadOnly(text: string): boolean {
  const clauses = instructionClauses(text)
  return (
    clauses.length > 0 &&
    clauses.every((clause) => {
      const subject = clause.trim().replace(/^(?:(?:could|can|would) you\s+)?(?:please\s+|请\s*)?/iu, '')
      // In a how-to question the speaker is the actor, including its coordinated steps.
      if (/^how (?:do|can|should|could) (?:I|we)\b/iu.test(subject)) return true
      // A coordinated noun in a status question is part of its subject.
      if (
        /^(?:what (?:is|are) (?:the )?)?[\w-]+(?: and [\w-]+)+ (?:status|state|progress|results?)$/iu.test(
          subject,
        )
      )
        return true
      if (/\band\b/iu.test(subject)) {
        // An independently directed second clause must also be conversational.
        return subject.split(/\band\b/iu).every((part) => explicitReadOnly(part))
      }
      return (
        /^(?:what|where|when|who|which|how|why|is|are|was|were|did|does)\b/iu.test(subject) ||
        /^(?:has|have) (?:you|we|they|I|he|she|it)\b/iu.test(subject) ||
        /^(?:has|have) (?:the |a |an )?[\w-]+ (?:been|already|ever|finished|completed|failed|succeeded)\b/iu.test(
          subject,
        ) ||
        /^do (?:you|we|they|I)\b/iu.test(subject) ||
        (text.trimEnd().endsWith('?') && /^(?:the )?[\w-]+ (?:status|state|progress)$/iu.test(subject)) ||
        /^tell me (?:about|what|where|when|how|why|whether)\b/iu.test(subject) ||
        (/^(?:read|list|show|explain|summari[sz]e|inspect|describe|quote|repeat)\b/iu.test(subject) &&
          !outsideReply(subject)) ||
        (/^(?:查看|列出|解释|总结|请问|什么|为什么|如何|是否)/u.test(subject) &&
          !/(?:(?:发(?:送)?|转(?:发|交)?|递(?:交)?|寄(?:送)?|交|写|分享|提交)给|发往|发送至|发送到|写入|保存到|上传至)/u.test(
            subject,
          )) ||
        /^(?:copy) (?:"literal"|this (?:text|sentence|paragraph)) (?:in|into|to) (?:this|your|the current) (?:reply|response)$/iu.test(
          subject,
        )
      )
    })
  )
}

/** Recognizing an outward request only withholds publication. Only instruction() binds arguments. */
export function requestsAction(text: string, tools: readonly RegisteredTool[]): boolean {
  if (explicitReadOnly(text)) return false
  return instructionClauses(text).some((clause) =>
    clause.split(/\band\b/iu).some((part) => {
      const command = commandText(part)
      if (explicitReadOnly(part)) return false
      return (
        tools.some((tool) => leadingVerb(tool, command)) ||
        /^(?:post|publish|distribute|send|email|forward|submit|share|update|modify|edit|delete|remove|duplicate|copy|move|save|upload|archive|deploy)\b/iu.test(
          command,
        ) ||
        /^have\s+.+\s+(?:duplicated|copied|moved|deleted|sent|updated|published|saved)\b/iu.test(command) ||
        (/^(?:summari[sz]e|write|read|list|show|describe|quote|repeat)\b/iu.test(command) &&
          outsideReply(command)) ||
        /^(?:发邮件|发送|转发|分发|提交|发布|删除|移除|复制|移动|修改|更新|上传|保存|写入)/u.test(command)
      )
    }),
  )
}

export function readOnlyInput(row: Event) {
  if (!object(row.data) || row.data.system !== undefined) return false
  const blocks = row.data.content
  if (!Array.isArray(blocks) || !blocks.length) return false
  const texts = blocks.map((b) =>
    object(b) && b.type === 'text' && b.reference === undefined && typeof b.text === 'string'
      ? b.text
      : undefined,
  )
  return texts.every((t): t is string => t !== undefined) && texts.every(explicitReadOnly)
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
