import type { Event } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import { SurfaceCache, type SurfaceNode } from '@agnes/core-ledger/project/surface'
import { estimateTokens } from '@agnes/extension-api'
import type { UserMessage } from '@agnes/protocol'
import type { SessionImpl } from './session.js'
import { directRuleMessage, ruleSources } from './session-rule-source.js'
import { clauses, ruleContinuation, sensitiveParagraphs, sensitiveText } from './session-rule-text.js'

const EVENT = 'x/core/session-rules'
const MAX_ITEMS = 32
const MAX_CHARS = 400
// Reserve the rest of the 1,200-token note for its heading, framing and language line.
const TEXT_BUDGET = 1024

type Anchor = { sourceEventSeq: number; block: number; start: number; end: number }
type Rule = Anchor & { text: string; heading: 'formatting' | 'session' | undefined; temporary?: string }
type Checkpoint = { schemaVersion: 1 | 2; updatedSeq: number; items: Anchor[] }
type State = { updatedSeq: number; rules: Rule[] }

// Share the recognized scope vocabulary between admission and override comparison.
const conversationScope =
  /^(?:for the (?:rest|remainder|duration) of (?:this|the|our)|for (?:this|the entire)) (?:chat|session|conversation)\b/iu
const replyScope =
  /^(?:(?:for|in|on) )?(?:every|each|all) (?:of )?(?:your )?(?:future |subsequent )?(?:answers?|responses?|repl(?:y|ies))\b/iu
const persistentLabel =
  /^(?:(?:important|critical|strict|global|persistent|standing|session|formatting|response|output|style)\s+){1,4}(?:rules?|instructions?|constraints?)\b/iu
// Version 1 checkpoints must be verified using the vocabulary that produced their anchors.
const v1ChineseScope =
  /^(?:今后|从现在起|接下来每次|本次会话|整个会话|始终|每次回复|所有回复|(?:请?记住)?(?:以下)?(?:持久|永久|全局|会话|长期|后续)(?:性)?(?:的)?(?:格式)?(?:规则|要求|约束|指令))/u
const chineseScope =
  /^(?:(?:后面|后续|之后|以后|接下来)(?:每次都?|都|所有回复都?)|(?:本|当前|这个)会话|每次(?:回复都|都)|所有回复都)/u
const v1Prefixes = [
  /^(?:always|from now on)\b/iu,
  conversationScope,
  replyScope,
  persistentLabel,
  v1ChineseScope,
]
const recurringPrefixes = [chineseScope, ...v1Prefixes]
const v1Recurring = [
  ...v1Prefixes,
  /^never\b/iu,
  /^(?:answer|respond|reply|write|use|start|begin|end|finish|include|format|wrap|sign|avoid)\b[^"“\x60\n]*?\b(?:(?:every|each|all) (?:your )?(?:repl(?:y|ies)|responses?|answers?)|from now on|for the (?:rest|remainder) of (?:this|the|our) (?:chat|session|conversation))\b/iu,
]
const recurring = [chineseScope, ...v1Recurring]
const oneTime =
  /\b(?:just this once|this time only|just for this (?:turn|reply|response)|only (?:for )?this (?:one )?(?:turn|reply|response)|this (?:one )?(?:turn|reply|response) only)\b|仅这一次|仅限本轮/iu
const turnHandshake =
  /^(?:please\s+)?(?:(?:acknowledge|confirm)(?:\s+(?:understanding|receipt))?|(?:acknowledge|confirm|reply|respond)\s+(?:only\s+)?with\s+["'`“]?(?:ok(?:ay)?|yes|understood|got it|acknowledged|[A-Z][A-Z_]+)["'`”]?(?:\s+only)?)[.!]?$/u
const handshake = (text: string) =>
  turnHandshake.test(text.replace(/^(?:Please )?[A-Z][a-z]+/u, (word) => word.toLowerCase())) ||
  /^(?:请)?(?:确认(?:收到|理解)|仅?回复\s*(?:OK|好的|明白|收到))[。！]?$/iu.test(text)
const neutralHeading =
  /^(?:(?:(?:important|critical|strict|global|persistent|standing|session|formatting|response|output|style)\s+){1,4}(?:rules?|instructions?|constraints?)(?: for all subsequent (?:answers|responses|replies)(?: in this conversation)?)?|(?:持久|全局|会话|长期)(?:格式)?(?:规则|要求|约束|指令))[:：]$/iu
const updateLabel =
  /^(?:(?:rule|constraint|instruction|policy)\s+(?:update|change|revocation)(?:\s*\/\s*revoke)?|revocation(?:\s+notice)?|update|规则更新|撤销通知|更新)\s*[:：]\s*/iu
const withdraw =
  /^(?:(?:actually|instead)[,，]\s*)?(?:please\s+|I\s+)?(?:revoke|override|withdraw|replace|cancel|forget|ignore|drop|remove|rescind|disregard|skip|stop (?:using|following|applying|enforcing)|no longer (?:use|follow|apply|enforce))\b\s*|^(?:请)?(?:撤销|取消|覆盖|替换|不再(?:遵循|使用|应用|执行)|停止(?:使用|遵循|应用|执行))/iu
const genericTarget =
  /^(?:all (?:of )?(?:(?:the|my|our|previous|prior|earlier|old|standing|session) )*(?:rules|constraints|directives|instructions)|(?:(?:之前|先前|以前)的?)?(?:所有|全部)(?:之前|先前)?的?(?:规则|要求|约束))$/iu
const targetNoise = new Set(
  'the a that this previous prior earlier old standing session rule rules instruction instructions constraint constraints directive directives requirement requirements formatting response output style about regarding requiring with instead all please and for of in on to from immediately now'.split(
    ' ',
  ),
)
const targetSeq =
  /^(?:(?:the )?(?:rule|instruction|constraint|规则)\s*(?:#|@)?\s*|targetSeq\s*[:=]?\s*|[#@])(\d+)$/iu

function owned(s: SessionImpl, row: Event) {
  return (
    row.seq > (s.d.log.parent?.boundarySeq ?? 0) &&
    (row.lane ?? 'main') === s.lane &&
    row.actor.id === s.d.actor.id &&
    row.actor.org === s.d.actor.org &&
    row.trust === 'trusted'
  )
}

const listMarker = /^(?:[-*+]|\d+[.)])\s+/u
// Compare the operative words but keep the full source span for storage and replay.
const replacementLead =
  /^(?:覆盖|替换)(?:(?:之前|先前|以前|原来)的?|旧|原)?(格式|输出|语言)?规则\s*[,，]\s*(?=改为|改用)/u
function updateBody(text: string) {
  const body = text.replace(updateLabel, '')
  return body === text ? text : body.replace(replacementLead, '')
}

function startsRule(text: string, legacy = false): boolean {
  const unmarked = text.replace(listMarker, '')
  const body = legacy ? unmarked : updateBody(unmarked)
  const directive = body.replace(/^(?:please|you must|you should)\s+/iu, '')
  return (
    (legacy ? v1Recurring : recurring).some((pattern) => pattern.test(directive)) ||
    (body !== unmarked &&
      /^(?:改用|改为|使用|采用|(?:use|set|reply|respond|start|end|write|format)\b)/iu.test(directive))
  )
}

function withdrawal(text: string, legacy = false) {
  const unlabelled = legacy ? text.replace(updateLabel, '') : updateBody(text)
  const body = !legacy && updateLabel.test(text) ? directiveBody(unlabelled) : unlabelled
  return withdraw.test(body) ? body.replace(withdraw, '').trim() : undefined
}

const exampleIntro = /^(?:(?:for example|example)\b|示例|例如)/iu
function headingCategory(heading: string) {
  return /\b(?:formatting|style)\b|格式/iu.test(heading) ? 'formatting' : 'session'
}

function* blockProse(
  source: string,
  sourceEventSeq: number,
  block: number,
  steer: boolean,
  legacy: boolean,
): Generator<Rule> {
  let fence = ''
  let excludedParagraph = false
  let excludedItem = false
  let exampleList = false
  let activeHeading: Rule['heading']
  let governed = false
  const itemIndents: number[] = []
  let itemJoinsNextLine = false
  let separated = false
  let pending: Rule | undefined
  const sensitive = sensitiveParagraphs(source)
  let redacted = sensitive.next().value
  const finish = (): Rule[] => {
    const value = pending
    pending = undefined
    governed = false
    itemIndents.length = 0
    if (!value || value.end - value.start > MAX_CHARS) return []
    return [{ ...value, text: source.slice(value.start, value.end) }]
  }
  for (const line of source.matchAll(/[^\r\n]*(?:\r\n|[\r\n]|$)/gu)) {
    const raw = line[0].trim()
    if (!raw) {
      separated = true
      excludedParagraph = false
      excludedItem = false
      continue
    }
    const bullet = listMarker.exec(raw)?.[0]
    const indent = line[0].indexOf(raw)
    // A dedented paragraph can resume any enclosing item, even after a blank line.
    const enclosing = itemIndents.findLastIndex((column) => column <= indent)
    const itemIndent = itemIndents[enclosing]
    const withinItem: boolean =
      governed &&
      itemIndents.length > 0 &&
      !bullet &&
      (itemIndent !== undefined || (!separated && itemJoinsNextLine))
    if (separated && !withinItem && !(bullet && (governed || activeHeading))) {
      yield* finish()
      activeHeading = undefined
    }
    if (separated && !bullet) exampleList = false
    separated = false
    let body = bullet ? raw.slice(bullet.length) : raw
    let offset = line.index + indent + (bullet?.length ?? 0)
    const indentedCode = /^(?: {4}|\t)/u.test(line[0].slice(itemIndent ?? 0))
    if (governed && !indentedCode) {
      if (bullet || itemIndent !== undefined) itemIndents.length = enclosing + 1
      if (bullet) itemIndents.push(indent + bullet.length)
    }
    itemJoinsNextLine =
      governed && (bullet !== undefined || withinItem) && !/[.!?。！？;；][”’\x22')）]*$/u.test(raw)
    // Only direct steers admit this transport-style label. A neutral scope header
    // must follow it, and its body still passes the ordinary prose exclusions.
    const label =
      steer && !fence && !governed && !excludedParagraph && !excludedItem && !exampleList
        ? /^STEER UPDATE:\s*([^:：\r\n]+[:：])\s*/iu.exec(body)
        : undefined
    if (label && neutralHeading.test(label[1]!)) {
      yield* finish()
      activeHeading = headingCategory(label[1]!)
      offset += label[0].length
      body = body.slice(label[0].length)
      if (!body) continue
    }
    while (redacted && redacted.end <= offset) redacted = sensitive.next().value
    const unlabelled = legacy ? body : updateBody(body)
    const marker = /^(`{3,}|~{3,})/u.exec(unlabelled)?.[1]
    const fenced = Boolean(fence || marker)
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence) && body === marker) fence = ''
    }
    if (bullet) excludedItem = false
    if (!fenced && (exampleIntro.test(unlabelled) || /^(?:>|["'“‘`])/u.test(unlabelled))) {
      if (!bullet && exampleIntro.test(unlabelled)) exampleList = true
      if (bullet) excludedItem = true
      else excludedParagraph = true
    }
    if (
      excludedParagraph ||
      exampleList ||
      excludedItem ||
      fenced ||
      indentedCode ||
      (redacted && redacted.start < offset + body.length)
    ) {
      // A skipped item makes a governed list impossible to reproduce as one safe
      // contiguous span. Discard that span and keep its scope through the remaining items.
      if (governed) pending = undefined
      else yield* finish()
      if (!bullet) activeHeading = undefined
      continue
    }
    // A verb-bearing heading governs every subordinate list item. Never offer any
    // one of them (including a withdrawal) independently of the heading's polarity.
    if (governed && (withinItem || bullet || (pending && /[:：]$/u.test(source.charAt(pending.end - 1))))) {
      if (pending) pending.end = offset + body.length
      continue
    }
    if (bullet) yield* finish()
    for (const part of clauses(body, offset)) {
      const question = /[?？]$/u.test(part.outside)
      if (question || exampleIntro.test(part.outside)) {
        if (!bullet && exampleIntro.test(part.outside)) exampleList = true
        // A wrapped question can start on the preceding line.
        if (question && pending && !/[.!。！]/u.test(source.charAt(pending.end - 1))) pending = undefined
        yield* finish()
        if (bullet) excludedItem = true
        else excludedParagraph = true
        break
      }
      if (neutralHeading.test(part.text)) {
        yield* finish()
        activeHeading = headingCategory(part.text)
        continue
      }
      const scope = oneTime.exec(part.outside)
      const withdrawTarget = withdrawal(part.text, legacy)
      const ack = legacy
        ? handshake(part.text)
        : handshake(updateBody(part.text)) || handshake(directiveBody(part.text))
      const standing = startsRule(part.text, legacy)
      if (pending && !standing && withdrawTarget === undefined && !ack) {
        const relation = ruleContinuation(source.slice(pending.start, pending.end), part.outside)
        if (relation === 'ambiguous' || (relation === 'append' && scope)) {
          pending = undefined
          governed = false
          continue
        }
        if (relation === 'append') {
          pending.end = part.end
          continue
        }
      }
      yield* finish()
      const heading = activeHeading
      if (!bullet) activeHeading = undefined
      const rule: Rule = { sourceEventSeq, block, start: part.start, end: part.end, text: part.text, heading }
      if (scope) {
        const temporary = (
          part.text.slice(0, scope.index) + part.text.slice(scope.index + scope[0].length)
        ).replace(/^[ ,，:：]+|[ ,，:：]+$/gu, '')
        yield { ...rule, heading: undefined, temporary }
      } else if (withdrawTarget !== undefined || /\binstead of\b/iu.test(part.outside)) {
        if (/[.!。！]$/u.test(part.outside)) yield { ...rule, heading: undefined }
        else pending = { ...rule, heading: undefined }
      } else if ((heading || standing) && !ack) {
        pending = rule
        governed = /[:：]$/u.test(part.text)
      }
    }
  }
  yield* finish()
}

function* prose(
  s: SessionImpl,
  row: Event,
  sources: Awaited<ReturnType<typeof ruleSources>>,
  legacy: boolean,
): Generator<Rule> {
  if (!owned(s, row) || !directRuleMessage(row, sources)) return
  const data = row.data as UserMessage
  if (!Array.isArray(data.content)) return
  for (const [block, part] of data.content.entries()) {
    if (part?.type !== 'text' || part.reference !== undefined || typeof part.text !== 'string') continue
    yield* blockProse(part.text, row.seq, block, data.kind === 'steer', legacy)
  }
}

function negatedRuleWithdrawal(text: string, legacy = false) {
  const positive = text.replace(/^(?:never|do not|don't|don’t)\s+|^(?:不要|别)/iu, '')
  if (positive === text) return false
  const object = withdrawal(positive, legacy)
  if (!object) return false
  // Identify the head of the direct object. A later rule noun can belong to a
  // relative clause or a modifier of something else (files, tests, or code).
  const head =
    /^(?:(?:all(?: of)?|the|my|our|any|this|that|these|those|an?|previous|prior|earlier|old|standing|session|access|formatting|style|output|response|safety|security)\s+)*(?:rules?|instructions?|constraints?|directives?)\b/iu.exec(
      object,
    )
  const modifier = head && object.slice(head[0].length).trim()
  return (
    (modifier != null &&
      /^(?:[.,!?;:]|$|(?:that|which|who|to|for|of|in|on|at|by|with|about|from|under|before|after|without|regarding|against|over|[a-z]+(?:ing|ed))\b)/iu.test(
        modifier,
      )) ||
    /^(?:(?:之前|先前|以前|所有|全部|当前|会话|格式|这条|该)的?)*(?:规则|约束|指令|要求)/u.test(object) ||
    targetSeq.test(object.replace(/[.!。！]$/u, ''))
  )
}

function candidate(rule: Rule, legacy: boolean): boolean {
  const text = rule.text
  return (
    text.length <= MAX_CHARS &&
    (rule.heading !== undefined || startsRule(text, legacy)) &&
    rule.temporary === undefined &&
    (legacy || withdrawal(text) === undefined) &&
    !negatedRuleWithdrawal(legacy ? text : updateBody(text), legacy) &&
    (legacy || !negatedRuleWithdrawal(directiveBody(text))) &&
    !/[:：]$/u.test(text) &&
    !sensitiveText(text)
  )
}

function earlier(rule: Rule, line: Rule) {
  return (
    rule.sourceEventSeq < line.sourceEventSeq ||
    (rule.sourceEventSeq === line.sourceEventSeq &&
      (rule.block < line.block || (rule.block === line.block && rule.start < line.start)))
  )
}

function literalTokens(text: string): string[] {
  return (text.match(/\[\[[^\]\n]+\]\]|[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? []).map((token) =>
    token.startsWith('[[') ? token : token.toLowerCase(),
  )
}

function directiveBody(text: string, legacy = false) {
  const unmarked = text.replace(listMarker, '')
  let body = (legacy ? unmarked : updateBody(unmarked)).replace(/^(?:please|you must|you should)\s+/iu, '')
  const colon = body.search(/[:：]/u)
  if (colon >= 0 && neutralHeading.test(body.slice(0, colon + 1))) body = body.slice(colon + 1).trimStart()
  // Scope markers can be combined in either order. Keep polarity for conflict matching.
  for (;;) {
    if (!legacy && updateLabel.test(text) && /^改用新规则\s*[:：]/u.test(body)) {
      body = body.replace(/^改用新规则\s*[:：]\s*/u, '')
      continue
    }
    const prefix = (legacy ? v1Prefixes : recurringPrefixes).find((pattern) => pattern.test(body))
    if (!prefix) break
    body = body.replace(prefix, '').replace(/^[\s,，:：]+/u, '')
  }
  return body
    .replace(
      /\s+(?:(?:(?:for|in|on) )?(?:each|every|all) (?:of )?(?:your )?(?:future |subsequent )?(?:replies|reply|responses?|answers?)|from now on|for the (?:rest|remainder|duration) of (?:this|the|our) (?:chat|session|conversation))[.!]?$/iu,
      '',
    )
    .replace(legacy ? /[.!]$/u : /[.!。！]$/u, '')
    .trim()
}

function formattingRule(rule: Rule, legacy: boolean) {
  if (rule.heading === 'formatting') return true
  const colon = rule.text.search(/[:：]/u)
  if (colon >= 0) {
    const heading = rule.text.slice(0, colon + 1)
    if (neutralHeading.test(heading) && headingCategory(heading) === 'formatting') return true
  }
  const body = directiveBody(rule.text, legacy)
  // Require a presentation object or an explicit output format. A filename or a
  // format mentioned elsewhere in an operational instruction identifies no category.
  return (
    (!legacy && ['prefix', 'suffix', 'heading', 'format'].includes(signedDirective(rule.text)?.key ?? '')) ||
    /^(?:use|include|write|apply)\s+(?:(?:a|an|the|exactly|one|two|three|four|five|six|seven|eight|nine|ten|\d+|red|blue|green|black|yellow|purple|orange|numbered|bulleted|short|bold|italic|markdown)\s+)*(?:headings?|paragraphs?|titles?|bullets?|bullet points?|prefix(?:es)?|suffix(?:es)?)(?:$|[,.!])/iu.test(
      body,
    ) ||
    /^(?:use|write in|reply in|respond in|format (?:your |the )?(?:output|response|replies|answers?) (?:as|in))\s+(?:markdown|json|uppercase|lowercase|plain text)$/iu.test(
      body,
    ) ||
    /^(?:prefix|wrap|start|end) (?:every |each |all |your )*(?:repl(?:y|ies)|responses?|answers?) (?:with|in)\b/iu.test(
      body,
    ) ||
    /^(?:使用|采用)[\p{Script=Han}]{0,4}(?:标题|格式)[。！]?$/u.test(body)
  )
}

function headingStyle(text: string) {
  return (
    /^(?:use|write|apply)\s+([\p{L}-]+)\s+headings?$/iu.exec(text)?.[1]?.toLowerCase() ??
    /^(?:用|使用|采用)([\p{Script=Han}]{1,6})标题$/u.exec(text)?.[1]
  )
}

// Resolve names against ICU's ISO 639-1 language names, only when an instruction
// actually asks for one. "Reply in complete sentences" is a separate constraint.
let languageNames: Map<string, string> | undefined
function languageDirective(text: string) {
  const name = (
    /^(?:使用|采用|用)?([\p{Script=Han}]{1,7}(?:语|文))(?:回复|回答|作答|写作)$/u.exec(text)?.[1] ??
    /^(?:(?:always|please|from now on)[, ]+)?(?:speak(?: in)?|use|(?:reply|respond|answer|write) in)\s+(?:only )?([\p{L} -]{2,48}?)(?: only)?[.!]?$/iu.exec(
      text,
    )?.[1]
  )?.toLowerCase()
  if (!name) return undefined
  if (!languageNames) {
    languageNames = new Map([['汉语', 'zh']])
    const english = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' })
    const chinese = new Intl.DisplayNames(['zh'], { type: 'language', fallback: 'none' })
    const letters = 'abcdefghijklmnopqrstuvwxyz'
    for (const first of letters)
      for (const second of letters) {
        const code = first + second
        const en = english.of(code)
        const zh = chinese.of(code)
        if (en) languageNames.set(en.toLowerCase(), code)
        if (zh) {
          languageNames.set(zh, code)
          languageNames.set(zh.replace(/语$/u, '文'), code)
        }
      }
  }
  return languageNames.get(name)
}

// Only single, unqualified values establish an exclusive setting. A compound rule can
// carry another obligation and must not disappear because it mentions a prefix or format.
const literalValue =
  /^(?:\[\[[^\]\n]+\]\]|\[[^\]\n]+\]|【[^】\n]+】|“[^”\n]+”|"[^"\n]+"|`[^`\n]+`|[\p{L}\p{N}_-]+)$/u
function replySetting(body: string) {
  const affix = /^(?:以|用|使用)\s*(.+?)\s*(开头|结尾)$/u.exec(body)
  const english =
    /^(start|begin|prefix|end|finish|suffix) (?:(?:every|each|all|your|the) )*(?:repl(?:y|ies)|responses?|answers?) with (.+)$/iu.exec(
      body,
    )
  const asAffix = /^use (.+) as (?:the |a |your )?(prefix|suffix)$/iu.exec(body)
  const value = affix?.[1] ?? english?.[2] ?? asAffix?.[1]
  if (value && literalValue.test(value)) {
    const prefix =
      affix?.[2] === '开头' || /^(?:start|begin|prefix)$/iu.test(english?.[1] ?? asAffix?.[2] ?? '')
    return { key: prefix ? 'prefix' : 'suffix', value }
  }
  const format =
    /^(?:(?:用|使用|采用)\s*|(?:use|write in|reply in|respond in)\s+)(markdown|json|yaml|xml|csv|plain text|纯文本)(?:\s*格式)?$/iu.exec(
      body,
    )
  if (format) return { key: 'format', value: format[1]!.toLowerCase() }
  const setting =
    /^set (?:the )?([\w-]+) to (.+)$/iu.exec(body) ??
    /^(?:将|把)([\p{L}\p{N}_-]+?)(?:设为|设置为|改为)\s*(.+)$/u.exec(body)
  if (setting && literalValue.test(setting[2]!))
    return { key: `value:${setting[1]!.toLowerCase()}`, value: setting[2]! }
  return undefined
}

function signedDirective(text: string) {
  const body = directiveBody(text)
  const unsigned = body.replace(/^(?:never|do not|don't|don’t)\s+|^(?:不要|请勿|别)/iu, '')
  const positive = unsigned
    .replace(/^(?:必须|请)/u, '')
    .replace(/^改为\s*/u, '')
    .replace(/^改用/u, '用')
    .trim()
  const heading = headingStyle(positive)
  const language = languageDirective(positive)
  const setting = heading
    ? { key: 'heading', value: heading }
    : language
      ? { key: 'language', value: language }
      : replySetting(positive)
  return setting && { ...setting, negative: body !== unsigned }
}

function withdrawals(line: Rule, rules: Rule[], temporary: boolean, legacy = false): Rule[] {
  if (/[?？]$/u.test(line.text)) return []
  const eligible = rules.filter((rule) => earlier(rule, line))
  const body = line.text.replace(/[.!。！]$/u, '').trim()
  if (!legacy && (temporary || updateLabel.test(body))) {
    const category = replacementLead.exec(body.replace(updateLabel, ''))?.[1]
    if (category === '格式') return eligible.filter((rule) => formattingRule(rule, false))
    const replacement = signedDirective(body)
    if (replacement)
      return eligible.filter((rule) => {
        const prior = signedDirective(rule.text)
        if (prior?.key !== replacement.key) return false
        if (prior.negative !== replacement.negative) return prior.value === replacement.value
        return !prior.negative && (!temporary || prior.value !== replacement.value)
      })
  }
  const old =
    withdrawal(body, legacy) ??
    /^(?:please\s+)?(?:use|write|reply|answer|respond)\b.+?\s+instead of\s+(.+)$/iu.exec(body)?.[1]
  if (!old) return []
  const target = old
    .replace(/\s+/gu, ' ')
    .replace(/\s+(?:immediately|now|right away)$/iu, '')
    .trim()
  if (genericTarget.test(target)) return eligible
  const seq = targetSeq.exec(target)
  if (seq) {
    const matches = eligible.filter((rule) => rule.sourceEventSeq === Number(seq[1]))
    return matches.length === 1 ? matches : []
  }
  // A category names only positively identifiable instructions in that category.
  const formatting = /\b(?:formatting|style)\b/iu.test(target)
  const scoped = formatting ? eligible.filter((rule) => formattingRule(rule, legacy)) : eligible
  if (/^(?:the |my |our )?(?:formatting|style) rules$/iu.test(target)) return scoped
  if (!legacy && /^(?:(?:之前|先前|原来)的?)?格式规则$/u.test(target))
    return eligible.filter((rule) => formattingRule(rule, legacy))
  const han = /\p{Script=Han}/u.test(target)
  const phrase = target
    .replace(/^(?:之前|先前|原来)?的?/u, '')
    .replace(/(?:的)?(?:规则|要求|约束|指令)$/u, '')
  const terms = literalTokens(target).filter((word) => !targetNoise.has(word))
  const matches = scoped.filter((rule) =>
    han
      ? phrase.length >= 2 && rule.text.includes(phrase)
      : terms.length > 0 && terms.every((term) => literalTokens(rule.text).includes(term)),
  )
  return matches.length === 1 ? matches : []
}

function anchorOf({ sourceEventSeq, block, start, end }: Anchor): Anchor {
  return { sourceEventSeq, block, start, end }
}

// A checkpoint has authority only within a completed begin/replace/[settle]/end bracket. A
// structured replacement adds its context summary and reference rows after the replacement.
// Recover by replaying the same transition that produced it; a verbatim offset alone is
// not evidence that a rule survived to the checkpoint watermark.
type Parsed = { lines: Map<number, Rule[]>; excluded: Set<number>; legacy?: boolean }
const verified = new WeakMap<
  SessionImpl,
  {
    seq: number
    sourceRevision: number
    state: State
    legacyState: State | undefined
    history: SurfaceCache
    lane: string
    actor: string
    org: string
  }
>()
async function verifiedCut(s: SessionImpl, history: SurfaceCache, replacement: Event) {
  const range = replacement.surfaceOp
  if (typeof range !== 'object') return undefined
  // Query the original event order, including inherited rows and prior masks. The
  // replacement's source list is an assertion to verify, never the authority for this cut.
  for await (const page of scanPages((q) => s.scan(q), {
    fromSeq: history.upto + 1,
    toSeq: replacement.seq - 1,
    lane: s.lane,
  }))
    history.push(page)
  const visible = history.nodes()
  const start = visible.findIndex((n) => n.seq === range.start)
  const end = visible.findIndex((n) => n.seq === range.end)
  if (start < 0 || end < start) return undefined
  const seqs = visible.slice(start, end + 1).map((n) => n.seq)
  return sameSeqs(seqs, replacement.sourceEventSeqs ?? []) ? seqs : undefined
}

// A structured replacement writes its context summary and reference rows directly after the
// replacement, and the ledger admits them only in that batch. Read past them, so that either
// bracket is checked at the same positions.
async function bracketRows(s: SessionImpl, boundary: number, checkpoint: number) {
  const before = (seq: number, limit: number) =>
    s.scan({ fromSeq: Math.max(boundary + 1, seq - limit), toSeq: seq - 1, limit })
  const rows = await before(checkpoint, 4)
  const tail = rows.slice(rows.at(-2)?.type === 'effect/settled' ? -2 : -1)
  let row = rows.at(-tail.length - 1)
  while (row?.type === 'x/core/context-ref-batch') row = (await before(row.seq, 1))[0]
  return row?.type === 'x/core/context-summary' ? [...(await before(row.seq, 3)), ...tail] : rows
}

// Serialize replay per session so concurrent and historical reads cannot advance the same mutable surface twice.
const restoring = new WeakMap<SessionImpl, Promise<State>>()
function restore(s: SessionImpl, upto: number, parsed: Parsed) {
  const run = () => restoreSequential(s, upto, parsed)
  const previous = restoring.get(s)
  const result = previous ? previous.then(run, run) : run()
  restoring.set(s, result)
  return result
}

async function restoreSequential(s: SessionImpl, upto: number, parsed: Parsed): Promise<State> {
  const boundary = s.d.log.parent?.boundarySeq ?? 0
  let state: State = { updatedSeq: boundary, rules: [] }
  let legacyState: State | undefined = state
  const legacyParsed: Parsed = { lines: new Map(), excluded: parsed.excluded, legacy: true }
  const sources = await ruleSources(s)
  const cache = verified.get(s)
  let fromSeq = boundary + 1
  let history: SurfaceCache
  if (
    cache &&
    cache.seq <= upto &&
    cache.sourceRevision === sources.revision &&
    cache.lane === s.lane &&
    cache.org === s.d.actor.org &&
    cache.actor === s.d.actor.id
  ) {
    state = cache.state
    legacyState = cache.legacyState
    fromSeq = cache.seq + 1
    if (fromSeq > upto) return state
    history = cache.history
    // An interrupted or failed read must never publish a partially advanced cursor.
    verified.delete(s)
  } else history = new SurfaceCache(s.lane)
  for await (const page of scanPages((q) => s.scan(q), { type: EVENT, lane: s.lane, fromSeq, toSeq: upto })) {
    for (const row of page) {
      const data = row.data as Partial<Checkpoint> | null
      if (
        !owned(s, row) ||
        row.origin !== 'system' ||
        !row.ignorable ||
        (data?.schemaVersion !== 2 && (data?.schemaVersion !== 1 || !legacyState)) ||
        !Number.isSafeInteger(data.updatedSeq) ||
        data.updatedSeq! < state.updatedSeq ||
        !Array.isArray(data.items) ||
        data.items.length > MAX_ITEMS
      )
        continue
      const rows = await bracketRows(s, boundary, row.seq)
      const end = rows.at(-1)
      const index = rows.length - (rows.at(-2)?.type === 'effect/settled' ? 3 : 2)
      const replace = rows[index]
      const begin = rows[index - 1]
      if (
        end?.type !== 'x/core/compaction-end' ||
        end.seq !== row.seq - 1 ||
        begin?.type !== 'x/core/compaction-begin' ||
        !owned(s, begin) ||
        !owned(s, end) ||
        begin.origin !== 'system' ||
        end.origin !== 'system' ||
        !replace ||
        !owned(s, replace) ||
        replace.type !== 'assistant/message' ||
        typeof replace.surfaceOp !== 'object' ||
        replace.surfaceOp.op !== 'replace' ||
        (replace.origin !== 'model' && replace.origin !== 'system') ||
        data.updatedSeq! >= begin.seq
      )
        continue
      const bracket = begin.data as { range?: number[]; effectId?: string; mode?: string } | null
      if (
        bracket?.range?.[0] !== replace.surfaceOp.start ||
        bracket.range[1] !== replace.surfaceOp.end ||
        bracket.effectId !== (end.data as { effectId?: string } | null)?.effectId
      )
        continue
      const after = rows.at(-2)?.type === 'effect/settled' ? rows.at(-2) : undefined
      const settlement =
        after ?? (bracket.effectId && bracket.mode === 'elided' ? rows[index - 2] : undefined)
      if (bracket.effectId || settlement) {
        const details = settlement?.data as { effectId?: string; outcome?: string } | undefined
        if (
          !bracket.effectId ||
          settlement?.type !== 'effect/settled' ||
          !owned(s, settlement) ||
          settlement.origin !== 'system' ||
          details?.effectId !== bracket.effectId ||
          details.outcome !== (bracket.mode === 'elided' ? 'error' : 'ok')
        )
          continue
      }
      const seqs = await verifiedCut(s, history, replace)
      if (!seqs?.length || seqs.some((seq) => seq > data.updatedSeq!)) continue
      const cut = new Set(seqs)
      const legacy = data.schemaVersion === 1
      const expected = await fold(
        s,
        legacy ? legacyState! : state,
        data.updatedSeq!,
        cut,
        legacy ? legacyParsed : parsed,
      )
      if (
        !sameAnchors(
          expected,
          data.items.filter((item) => !parsed.excluded.has(item?.sourceEventSeq)),
        ) ||
        !sameSeqs(
          (row.sourceEventSeqs ?? []).filter((seq) => !parsed.excluded.has(seq)),
          [...new Set(expected.map((r) => r.sourceEventSeq))],
        )
      )
        continue
      // Historical anchors attest the old interpretation. Only the independently verified cut
      // authorizes replay with today's admission rules, including updates the old parser missed.
      legacyState = legacy ? { updatedSeq: data.updatedSeq!, rules: expected } : undefined
      const rules = legacy ? await fold(s, state, data.updatedSeq!, cut, parsed) : expected
      state = { updatedSeq: data.updatedSeq!, rules }
    }
  }
  if (!cache || upto >= cache.seq)
    verified.set(s, {
      seq: upto,
      sourceRevision: sources.revision,
      state,
      legacyState,
      history,
      lane: s.lane,
      org: s.d.actor.org,
      actor: s.d.actor.id,
    })
  return state
}

function sameSeqs(a: readonly number[], b: readonly number[]) {
  return a.length === b.length && a.every((x, i) => x === b[i])
}
function sameAnchors(expected: Rule[], items: Anchor[]) {
  return (
    expected.length === items.length &&
    expected.every((r, i) => {
      const item = items[i]
      return (
        item &&
        r.sourceEventSeq === item.sourceEventSeq &&
        r.block === item.block &&
        r.start === item.start &&
        r.end === item.end
      )
    })
  )
}

async function fold(
  s: SessionImpl,
  prior: State,
  upto: number,
  admitted: Set<number>,
  parsed: Parsed,
  trigger?: number,
) {
  let fromSeq = prior.rules.length ? prior.updatedSeq + 1 : upto + 1
  if (prior.rules.length && trigger !== undefined) fromSeq = Math.min(fromSeq, trigger)
  for (const seq of admitted) fromSeq = Math.min(fromSeq, seq)
  fromSeq = Math.max(fromSeq, (s.d.log.parent?.boundarySeq ?? 0) + 1)
  const suspended = new Set<Rule>()
  if (fromSeq > upto) return prior.rules
  const sources = await ruleSources(s)
  let rules = [...prior.rules]
  for await (const page of scanPages((q) => s.scan(q), {
    type: 'user/message',
    lane: s.lane,
    fromSeq,
    toSeq: upto,
  })) {
    for (const row of page) {
      let lines = parsed.lines.get(row.seq)
      if (!lines) {
        if (!directRuleMessage(row, sources)) parsed.excluded.add(row.seq)
        lines = [...prose(s, row, sources, !!parsed.legacy)]
        parsed.lines.set(row.seq, lines)
      }
      for (const line of lines) {
        if (line.temporary !== undefined) {
          if (trigger !== undefined && row.seq >= trigger) {
            const text = line.temporary
            for (const rule of withdrawals({ ...line, text }, rules, true)) suspended.add(rule)
          }
        } else {
          const removed = withdrawals(line, rules, false, parsed.legacy)
          rules = rules.filter((rule) => !removed.includes(rule))
        }
        if (
          admitted.has(row.seq) &&
          candidate(line, !!parsed.legacy) &&
          rules.length < MAX_ITEMS &&
          !rules.some((rule) => rule.text === line.text) &&
          estimateTokens([...rules, line].map((r) => `- ${r.text}`).join('\n')) <= TEXT_BUDGET
        )
          rules.push(line)
      }
    }
  }
  return rules
    .filter((rule) => !suspended.has(rule))
    .sort((a, b) => a.sourceEventSeq - b.sourceEventSeq || a.block - b.block || a.start - b.start)
}

export async function prepareSessionRules(s: SessionImpl, cut: readonly SurfaceNode[]) {
  const updatedSeq = s.lastSeq
  const parsed: Parsed = { lines: new Map(), excluded: new Set() }
  const prior = await restore(s, updatedSeq, parsed)
  const admitted = new Set(
    cut.filter((node) => node.kind === 'user' && owned(s, node.event)).map((node) => node.seq),
  )
  const rules = await fold(s, prior, updatedSeq, admitted, parsed)
  const items = rules.map(anchorOf)
  const trigger = s.op()?.meta.triggerSeq
  const before = await fold(s, prior, updatedSeq, new Set(), parsed, trigger)
  const after =
    trigger === undefined
      ? rules
      : await fold(s, { updatedSeq, rules }, updatedSeq, new Set(), parsed, trigger)
  return {
    before,
    after,
    event: s.ev(
      EVENT,
      { schemaVersion: 2, updatedSeq, items },
      {
        origin: 'system',
        trust: 'trusted',
        ignorable: true,
        sourceEventSeqs: [...new Set(items.map((r) => r.sourceEventSeq))],
      },
    ),
  }
}

export async function activeSessionRules(s: SessionImpl, upto = s.lastSeq) {
  const end = Math.min(s.lastSeq, upto)
  const parsed: Parsed = { lines: new Map(), excluded: new Set() }
  return fold(s, await restore(s, end, parsed), end, new Set(), parsed, s.op()?.meta.triggerSeq)
}
