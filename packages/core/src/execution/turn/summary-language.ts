import type { SourceBlock } from '@agnes/core-common/context-pipeline'
import { CoreError, type Event } from '@agnes/core-common/types'
import type { UserMessage } from '@agnes/protocol'
import { isHarnessNote } from '@agnes/protocol'
import { promptLanguage, promptProse } from '../../request/note-language.js'
import type { Planning } from './structured-compaction.js'
import { verifiedSourceText } from './summary-fidelity.js'
import { classifySource, sourceParts } from './summary-origin.js'

// Only remove recognizable data. Undetermined prose is a refusal, while identifiers
// alone leave the choice open for a retained user message.
function dataLanguage(source: string) {
  const text = promptProse(source)
  if (/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(text)) return 'unsupported'
  // Repeated numeric rows should not drown out the surrounding request.
  // Count their wording once per run for detection only. Never alter the source.
  let previous: string | undefined
  const proseRows = text.split('\n').filter((line) => {
    let fields = 0
    const shape = line.replace(/\d+/gu, () => {
      fields++
      return '#'
    })
    if (fields > 1 && previous === shape) return false
    previous = fields > 1 ? shape : undefined
    return true
  })
  const unnumbered = proseRows.join('\n').replace(/\b\d+[.)][ \t]+[\p{Script=Latin}'-]+(?=\s|$)/gu, ' ')
  const prose = unnumbered.replace(/\S+/gu, (token) =>
    /^[\w./:-]+$/u.test(token) && /[\d_]/u.test(token) ? ' ' : token,
  )
  if (!/\p{L}/u.test(prose)) return undefined
  // A long run of codes may share a line with the introductory sentence. Require
  // either fixed-width fields or explicit list separators before setting it aside.
  const sentences = prose.split(/(?<=\p{L}[.!?:])\s+|\n+/u)
  const headers = sentences.filter((sentence) => {
    const fields = sentence
      .trim()
      .split(/[\s,]+|\.{3,}/u)
      .filter(Boolean)
    if (fields.length < 16 || !fields.every((field) => /^[a-z]+$/iu.test(field))) return true
    return !/,|\.{3,}/u.test(sentence) && !fields.every((field) => field.length === fields[0]!.length)
  })
  return promptLanguage(headers.join(' ')) ?? 'unsupported'
}

function unavailableLanguage(reason: string): never {
  throw new CoreError('E_ENVELOPE', reason, { recovery: 'summary-language' })
}

// An inline example can make a long owner question mixed material. Use the
// surrounding prose as a language hint only, retaining every other source rule.
function surroundingLanguage(event: Event, index: number, text: string) {
  const data = event.data as UserMessage
  const block = data.content[index]
  if (block?.type !== 'text') return
  const prose = text.replace(/"[^"\r\n]*"|“[^”\r\n]*”|「[^」\r\n]*」|‘[^’\r\n]*’/gu, ' ')
  if (prose === text) return
  const view = { ...data, content: [{ ...block, text: prose }] }
  if (classifySource({ ...event, data: view }, 0) !== 'owner-task') return
  return promptLanguage(prose) ?? dataLanguage(prose)
}

function requestedLanguage(text: string, excluded: Set<string>) {
  const directives =
    /(?:使用|用|以)\s*((?:简体)?中文|英语|英文|[\p{Script=Han}]{1,6}(?:语|文))(?:简短|简要|详细)?(?:回答|写|总结|回复|生成|输出)|\b(?:summari[sz]e|write|respond|answer|reply) in ((?:simplified )?Chinese|English|French|German|Japanese|Korean|Spanish|Portuguese|Russian|Arabic|Italian|Hindi|Thai)\b|(日本語)で(?:答え|回答|返信|要約)/giu
  for (const match of [...text.matchAll(directives)].reverse()) {
    const name = match[1] ?? match[2] ?? match[3]!
    const language = /^(?:英语|英文|English)$/iu.test(name)
      ? 'en'
      : /^(?:(?:简体)?中文|(?:simplified )?Chinese)$/iu.test(name)
        ? 'zh'
        : 'unsupported'
    // The negation must govern this response verb. "Do not forget to answer" negates
    // forgetting, while "do not answer" negates the language directive itself.
    const before = text.slice(0, match.index)
    if (/(?:不要|请勿|禁止|不得|别|不|不能|\b(?:never|not|avoid|don't))\s*$/iu.test(before)) {
      excluded.add(language)
      continue
    }
    if (language === 'unsupported')
      unavailableLanguage('no localized summary renderer for the requested language')
    if (!excluded.has(language)) return language as 'en' | 'zh'
  }
}

function retainedLanguage(p: Planning, end: number, excluded: Set<string>) {
  for (const node of p.surface.toReversed()) {
    if (node.seq === end) break
    if (node.kind !== 'user') continue
    const data = node.event.data as UserMessage
    const owner = data.content.flatMap((block, i) =>
      block.type === 'text'
        ? sourceParts(node.event, i, block.text).filter((part) => part.purpose === 'owner-task')
        : [],
    )
    if (!owner.length) continue
    const text = owner.map((part) => part.text).join('\n')
    const explicit = requestedLanguage(text, excluded)
    if (explicit) return explicit === 'en' ? 'English' : 'Chinese'
    return promptLanguage(text) ?? 'unsupported'
  }
}

export function summaryLanguage(
  p: Planning,
  blocks: SourceBlock[],
  end: number,
  instructions?: string,
): 'en' | 'zh' {
  const { history } = p
  const excluded = new Set<string>()
  let explicit = requestedLanguage(instructions ?? '', excluded)
  let inferred: string | undefined
  let ownerSeq: number | undefined
  let ownerText = ''
  for (const b of blocks.toReversed()) {
    if (b.purpose !== 'owner-task') continue
    const text = verifiedSourceText(history, b)
    if (!text.trim()) continue
    explicit ??= requestedLanguage(text, excluded)
    // Sentence spans locate citations. Infer language from the owner's prose in the
    // whole message so a final fragment of a log or identifier cannot decide it.
    if (ownerSeq !== b.origin.seq) {
      if (ownerSeq !== undefined) inferred ??= promptLanguage(ownerText) ?? dataLanguage(ownerText)
      ownerText = ''
      ownerSeq = b.origin.seq
    }
    if (!inferred) ownerText = `${text}\n${ownerText}`
  }
  inferred ??= promptLanguage(ownerText) ?? dataLanguage(ownerText)
  const locale = blocks.findLast((b) => b.purpose === 'owner-task')
  for (const b of blocks.toReversed()) {
    // Large plain prompts are stored as material. If the previous owner's
    // prose was ambiguous, use the newer prompt's language within this cut.
    const newer = inferred === 'unsupported' && !explicit && locale && b.origin.seq > locale.origin.seq
    if (inferred && !newer) break
    if (b.role !== 'user' || b.purpose !== 'material') continue
    // Runtime and hook context notes are written by the harness in its own language, not the owner's.
    const event = history.rows.get(b.origin.seq)!.event
    const data = event.data as UserMessage
    if (isHarnessNote(data.kind) || data.system) continue
    const plain = classifySource(event, b.block) === 'owner-task'
    if (newer && (event.actor.role !== 'owner' || b.bytes[0] !== 0)) continue
    const text = verifiedSourceText(history, b)
    if (newer && !plain) {
      inferred = surroundingLanguage(event, b.block, text) ?? inferred
      break
    }
    inferred = promptLanguage(text)
    // A long owner prompt is stored as material. Preserve its language veto, without
    // treating a quoted material directive as the owner's choice of renderer.
    if (plain && event.actor.role === 'owner') requestedLanguage(text, excluded)
    // A translated name or unit in a long attachment can make the whole block
    // ambiguous. Its separate introductory paragraph still supplies a language
    // hint, without turning instructions inside the attachment into owner rules.
    if (b.bytes[1] - b.bytes[0] > 2048) {
      const boundary = /\r?\n[ \t]*\r?\n/u.exec(text)
      if (boundary) {
        const lead = text.slice(0, boundary.index)
        inferred ??= promptLanguage(lead)
        // A title in the source language can dominate script detection. Honor
        // only a separate, plain owner request before the document starts.
        if (
          !explicit &&
          event.actor.role === 'owner' &&
          b.bytes[0] === 0 &&
          b.block === 0 &&
          /[：:]\s*$/u.test(lead)
        ) {
          const preface = { ...data, content: [{ ...data.content[0]!, text: lead }] }
          if (classifySource({ ...event, data: preface }, 0) === 'owner-task')
            explicit = requestedLanguage(lead, excluded)
        }
      }
    }
    inferred ??= dataLanguage(text)
    if (newer) {
      inferred ??= 'unsupported'
      break
    }
  }
  if (explicit) return explicit
  if (!inferred && blocks.some((b) => b.role === 'user')) inferred = retainedLanguage(p, end, excluded)
  if (inferred === 'Chinese' && !excluded.has('zh')) return 'zh'
  if (inferred === 'English' && !excluded.has('en')) return 'en'
  const pin =
    locale && (history.rows.get(locale.origin.seq)?.event.data as UserMessage | undefined)?.titleLocale
  if (pin === 'zh-CN' && !excluded.has('zh')) return 'zh'
  if (pin === 'en' && !excluded.has('en')) return 'en'
  return unavailableLanguage('no localized summary renderer for this language')
}
