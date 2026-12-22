import { redactSecrets } from '@agnes/extension-api'

const quoteEnds: Readonly<Record<string, string | undefined>> = {
  '"': '"',
  '`': '`',
  '“': '”',
  '‘': '’',
  '「': '」',
  '『': '』',
}

// Emit disjoint source slices in a single traversal. The matching view masks quoted
// literals while preserving their UTF-16 offsets; the ledger always uses the original.
export function* clauses(text: string, offset: number) {
  let start = 0,
    quote = '',
    quotedAt = 0
  let literals: [number, number][] = []
  const part = (end: number) => {
    const slice = text.slice(start, end)
    const pieces: string[] = []
    let cursor = start
    for (const [left, right] of literals) {
      // An open quote masks its contents but cannot establish a complete literal list item.
      const marker = quote && left === quotedAt ? '\uFFFD' : '\uFFFC'
      pieces.push(text.slice(cursor, left), marker.padEnd(right - left))
      cursor = right
    }
    pieces.push(text.slice(cursor, end))
    const outside = literals.length ? pieces.join('') : slice
    literals = []
    return { start: offset + start, end: offset + end, text: slice, outside }
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === quote && text[i - 1] !== '\\') {
        literals.push([quotedAt, i + 1])
        quote = ''
      }
      continue
    }
    const closing = quoteEnds[c] ?? (c === "'" && !/\w/u.test(text[i - 1] ?? '') ? c : undefined)
    if (closing) {
      quote = closing
      quotedAt = i
      continue
    }
    const chinese = /[。！？；;]/u.test(c)
    if (!chinese && (!/[.!?]/u.test(c) || (i + 1 < text.length && !/\s/u.test(text[i + 1]!)))) continue
    yield part(i + 1)
    while (i + 1 < text.length && /\s/u.test(text[i + 1]!)) i++
    start = i + 1
  }
  if (start < text.length) {
    if (quote) literals.push([quotedAt, text.length])
    yield part(text.length)
  }
}

// Check contiguous prose before dropping a heading or splitting it into separate instructions.
// Tracking paragraph boundaries once also covers a credential label on an otherwise ordinary line.
export function sensitiveText(text: string) {
  if (redactSecrets(text) !== text) return true
  if (!/[:：]/u.test(text)) return false
  // A soft line break can occur anywhere in a credential label. Screen the full
  // heading before its colon, including plural nouns, regardless of line layout.
  const credential =
    /\b(?:pass(?:word|phrase|wd)s?|secrets?|tokens?|keys?|(?:api|access)[ _-]?(?:keys?|tokens?)|credentials?)\b|密码|密碼|口令|密钥|密鑰|密匙|秘钥|金鑰|令牌|權杖|凭据|憑據|凭证|憑證|机密|機密|秘密/iu
  for (const part of clauses(text, 0)) {
    const colon = Math.max(part.text.lastIndexOf(':'), part.text.lastIndexOf('：'))
    if (colon >= 0 && credential.test(part.text.slice(0, colon))) return true
  }
  return false
}

export function* sensitiveParagraphs(source: string) {
  let start = 0
  // Markdown permits blank lines between a list's heading and its items, and between items.
  // Preserve that same source context during screening, before neutral headers can be removed.
  const nextItem = /[ \t]*(?:[-*+]|\d+[.)])[ \t]+/uy
  for (const gap of source.matchAll(/(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r(?!\n)|\n))+|$/gu)) {
    const end = gap.index
    nextItem.lastIndex = end + gap[0].length
    if (gap[0] && nextItem.test(source)) continue
    if (sensitiveText(source.slice(start, end))) yield { start, end }
    start = end + gap[0].length
  }
}

const explicitScope =
  /^(?:(?:this (?:rule|restriction) )?applies (?:only )?(?:(?<condition>if|when)|to|for|in)\b|(?:这(?:条|项)规则|该规则)(?:适用|(?:仅|只)(?:(?<zhCondition>在|当)|适用|限于|用于|针对)))/iu
const referenceToRule = /^(?:this (?:rule|restriction)\b|该规则|这(?:条|项)规则)/iu
const conditional = /^(?:(?:unless|if|when|provided|except|only if|only when)\b|除非|如果|若|当|仅当|仅限)/iu
const newAction = /\b(?:then|please)\b|然后|(?:^|[\s，,:：]|时|后|前|间)请|否则|就要/iu

// Recognize a predicate before interpreting conjunctions or plurals as a list of labels.
const commandVerb =
  /^(?:(?:(?<verbOnly>applaud|revise|summari[sz]e|notify|submit|approve|publish|attach|deliver|complete|verify|confirm|cancel|reject|accept|assign|escalate|remind|attend|omit|ignore|append|prepend|replace|deploy|finali[sz]e|reconcile)|stand|read|write|review|check|edit|print|copy|save|(?<transitive>send|archive)|e-?mail|mail|sort|draft|call|change|delete|remove|update|create|open|close|move|reply|ask|tell|forward|schedule|upload|export|finish|pay|share|merge|dispatch|ship)\b|整理|收集|归档|检查|核对|打开|关闭|复制|记录|翻译|阅读|总结|编辑|打印|保存|发送)/iu

function hasCommand(text: string): boolean {
  const verb = commandVerb.exec(text)
  return !!verb && /[\p{L}\uFFFC]/u.test(text.slice(verb[0].length))
}

// These introducers govern objects ("in letters", "when preparing letters"), not an arbitrary clause.
const objectScope =
  /^(?:(?:except (?:(?<objectException>in|for)|(?<adjunct>on|during|after|before))|only when [a-z-]+ing|(?:this (?:rule|restriction) )?applies (?:only )?(?:(?:to|in|for)|when [a-z-]+ing))\s+|仅限(?:于)?|(?:这(?:条|项)规则|该规则)(?:仅|只)?(?:适用于|限于|用于|针对))/iu
// Keep the delimiter on each item: an Oxford comma can disambiguate a compound following an adjunct.
const listSeparator =
  /[,，、]\s*(?:(?:and|or)\b\s*)?|(?<=\s)(?:and|or)(?=\s)|以及|或者|并且|而且|还要|[或及与和并且]/giu
const conjunction = /\b(?:and|or)\b|并且|而且|[、或及与和]/iu
const compoundNounLabel =
  /^(?:(?:review|draft|print|copy|check|e-?mail|mail)\s+(?:cop(?:y|ies)|drafts?|versions?|editions?|sheets?|forms?|lists?|runs?|logs?|notes?|docs?|documents?|files?|records?|reports?|templates?|modes?|sets?|items?|entr(?:y|ies)|pass(?:es)?|messages?|emails?|mails?|threads?|repl(?:y|ies)|letters?|memos?|alerts?|notifications?|notices?|digests?|headers?|summar(?:y|ies)|attachments?)|(?:e-?mail|mail)\s+(?:address(?:es)?|subject\s+lines?|bod(?:y|ies)|footers?|signatures?|domains?|accounts?|alias(?:es)?|folders?|filters?|chains?|links?|previews?|formats?|rules?|fields?|(?:in)?box(?:es)?|banners?|receipts?))$/iu
const mailSamples = /^(?:e-?mail|mail)\s+samples?$/iu
const nonNominalWord =
  /\b(?:the|a|an|this|that|these|those|your|my|our|his|her|their|its|me|us|him|them|you|it|i|we|he|she|they|is|are|will|must|should|do|does|did|not|never|can|could|would|might|let|today|tomorrow|tonight|yesterday|now|later|soon|here|there|every|everyone|everybody|anyone|anybody|someone|somebody|nobody|immediately|promptly|directly|privately|separately|asap|urgently)\b/iu
const deadlinePhrase =
  /\b(?:by|before|until|after|at)\s+(?:noon|midnight|eod|cob|today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|end\s+of|\d{1,2}(?::\d{2})?(?:\s*(?:am|pm))?)\b|(?:今天|明天|今晚|稍后)请/iu
const imperativeSyntax =
  /^(?:(?:do\s+not|don['’]t|never|stop)\s+[\p{L}\uFFFC]|(?:不要|别|勿|请勿)|[\p{Script=Latin}-]+\s+(?:the|this|that|these|those|your|our|my|his|her|their|its|me|us|him|them|you|it)\b)/iu

function independentAction(main: string): boolean {
  return hasCommand(main) || newAction.test(main) || imperativeSyntax.test(main) || deadlinePhrase.test(main)
}

function nounLabel(label: string): boolean {
  if (imperativeSyntax.test(label) || newAction.test(label) || deadlinePhrase.test(label)) return false
  if (label === '\uFFFC' || /^[\p{Script=Han}]+$/u.test(label)) return true
  const bare = label.replace(/^(?:the|a|an|my|your|our|his|her|their|its)\s+/iu, '')
  return (
    /^(?:[\p{Script=Latin}-]+\s+)*[\p{Script=Latin}-]+$/u.test(bare) &&
    !nonNominalWord.test(bare) &&
    !/\bmay\b/u.test(bare) &&
    !commandVerb.exec(bare)?.groups?.verbOnly
  )
}

function listItems(text: string) {
  const items: { label: string; before: string }[] = []
  let start = 0
  let before = ''
  for (const match of text.matchAll(listSeparator)) {
    const next = match.index + match[0].length
    // A single 并 or 且 may occur inside a word. Split it only before an action.
    if (match[0] === '并' || match[0] === '且') {
      const rest = text.slice(next)
      if (!commandVerb.test(rest) && !imperativeSyntax.test(rest) && !rest.startsWith('请')) continue
    }
    items.push({ label: text.slice(start, match.index).trim(), before })
    start = next
    before = match[0].trim()
  }
  items.push({ label: text.slice(start).trim(), before })
  return items
}

type Continuation = 'append' | 'separate' | 'ambiguous'

function isCompoundNoun(label: string, requireDocumentHead = false): boolean {
  return (
    nounLabel(label) && (compoundNounLabel.test(label) || (!requireDocumentHead && mailSamples.test(label)))
  )
}

function taskItem({ label }: { label: string }): boolean {
  return independentAction(label) && !isCompoundNoun(label)
}

function governedEnumeration(outside: string): Continuation | undefined {
  const scope = objectScope.exec(outside)
  if (!scope) return undefined
  const objects = outside.slice(scope[0].length).replace(/[.!?。！？;；]$/u, '')
  const items = listItems(objects)
  if (items.length === 1) {
    const { label } = items[0]!
    return /^(?:e-?mail|mail)\s+/iu.test(label) && !isCompoundNoun(label) ? 'ambiguous' : undefined
  }
  if (items.every(({ label }) => label === '\uFFFC')) return 'append'
  const predicates = items.filter(({ label }) => hasCommand(label))
  const last = items.at(-1)
  // A conjunction in an earlier item cannot authorize a new comma-spliced clause at the end.
  if (last && conjunction.test(last.before) && items.every(({ label }) => nounLabel(label))) {
    const serialComma = /^,\s*(?:and|or)$/iu.test(last.before)
    // In "Except for drafts, mail samples and reports", the comma could introduce a new task.
    const openException = scope.groups?.objectException !== undefined && !serialComma
    if (
      !predicates.length ||
      (!scope.groups?.adjunct &&
        predicates.every(({ label, before }) => isCompoundNoun(label, openException && before === ',')))
    )
      return 'append'
    const compound = predicates[0]
    if (predicates.length === 1 && compound && isCompoundNoun(compound.label)) {
      if (compound === items[0] || compound === last) return 'append'
      if (items.length === 3 && serialComma) return 'append'
    }
  }
  // A coordinating conjunction alone cannot detach an unverified task from an object qualifier.
  const comma = items.findIndex(({ before }) => /^[,，]/u.test(before))
  if (comma < 0) return 'ambiguous'
  const first = items[comma]!.label
  if (items.slice(comma + 1).some(taskItem)) return undefined
  // An uncertain prepositional object must not turn the preceding rule into an unconditional one.
  if (isCompoundNoun(first)) return 'ambiguous'
  if (scope.groups?.objectException && nounLabel(first) && !commandVerb.exec(first)?.groups?.transitive)
    return 'ambiguous'
  return undefined
}

function coordinatedTask(text: string): boolean {
  return listItems(text.replace(/[.!?。！？;；]$/u, ''))
    .slice(1)
    .some(taskItem)
}

function conditionalScope(outside: string): Continuation {
  const split = /[,，:：]/u.exec(outside)
  if (!split) {
    if (coordinatedTask(outside)) return 'ambiguous'
    if (newAction.test(outside))
      return /\bplease\s+\p{L}|请\p{Script=Han}/iu.test(outside) ? 'separate' : 'ambiguous'
    return /^(?:(?:unless|except|only if|only when)\b|除非|仅当|仅限)/iu.test(outside)
      ? 'append'
      : 'ambiguous'
  }
  return independentAction(outside.slice(split.index + 1).trim()) ? 'separate' : 'ambiguous'
}

export function ruleContinuation(previous: string, outside: string): Continuation {
  if (/[.!?。！？;；]$/u.test(previous)) {
    const enumeration = governedEnumeration(outside)
    if (enumeration) return enumeration
    if (conditional.test(outside)) return conditionalScope(outside)
    const scope = explicitScope.exec(outside)
    if (scope) {
      if (newAction.test(outside)) return 'ambiguous'
      const qualifier = outside.slice(scope[0].length).replace(/[.!?。！？;；]$/u, '')
      const split = /[,，、:：]/u.exec(qualifier)
      if (!split) return coordinatedTask(qualifier) ? 'ambiguous' : 'append'
      if (!(scope.groups?.condition || scope.groups?.zhCondition) || /[:：]/u.test(split[0]))
        return 'ambiguous'
      // The first clause supplies the first object. Require positive coordination among its remaining objects.
      let tail = qualifier.slice(split.index)
      if (scope.groups?.zhCondition) tail = tail.replace(/时(?:适用)?$/u, '')
      const items = listItems(tail).slice(1)
      return conjunction.test(items.at(-1)?.before ?? '') &&
        items.every((item) => nounLabel(item.label) && !taskItem(item))
        ? 'append'
        : 'ambiguous'
    }
    return referenceToRule.test(outside) ? 'ambiguous' : 'separate'
  }
  if (
    /^(?:(?:unless|except|provided|when|if|only if|as long as|even if)\b|除非|除外|但仅|仅当|如果|当.+时)/iu.test(
      outside,
    )
  )
    return 'append'
  const softWrap =
    /(?:[,，、]|\b(?:a|an|the|with|of|to|and|or|that|in|using|include|use|following))$/iu.test(previous) ||
    /^(?:(?:and|or|with|without|for|before|after|instead of|which|that)\b|以及|并且|或者)/iu.test(outside)
  return softWrap ? 'append' : 'separate'
}
