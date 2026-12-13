/**
 * The closing line of every Core note that asks the model to do or write something (turn limits,
 * the measured turn time, a progress check, the unattended-run and child-receipt notes). The notes
 * are English; without a language line a model answering one tended to switch its working language
 * to the note's, or to another, mid-task. This wording names no language: it is the fallback for a
 * prompt whose language `promptLanguage` cannot tell.
 */
export const NOTE_LANGUAGE = 'Keep working and replying in the language the user and the task use.'

/**
 * The language line naming the language the user wrote in. A rule that names no language leaves the
 * model to decide which language "the user" uses, and the newest user-role message it sees is often
 * an English Core note, not the user; in English tasks such a rule coincided with final replies in
 * the model's own default language. Naming the language leaves nothing to decide.
 */
export const noteLanguageLine = (language?: string): string =>
  language ? `The user writes in ${language}; keep working and replying in ${language}.` : NOTE_LANGUAGE

/** A Core note's text with its closing language line. */
export const withNoteLanguage = (text: string, language?: string): string =>
  `${text}\n${noteLanguageLine(language)}`

/**
 * Common English function words, leaving out those other Latin-script languages share (`a`, `in`,
 * `on`, `was`): a Latin-script prompt that uses them is taken as English.
 */
const ENGLISH_WORDS = new Set(
  'and are at be but by can does for from has have how if into is it its make not of please should that the their them then there these this to were what when where which while why with you your'.split(
    ' ',
  ),
)

// Terse technical summaries often name many more products, datasets and variables
// than natural prose. Require varied grammatical evidence across entries instead of
// letting a single heading decide the language of a whole list.
function hasEnglishEntries(text: string): boolean {
  const words = new Set<string>()
  let entries = 0
  for (const entry of text.split('\n')) {
    const grammar = (entry.toLowerCase().match(/\p{Script=Latin}+/gu) ?? []).filter((w) =>
      ENGLISH_WORDS.has(w),
    )
    if (grammar.length < 2) continue
    entries++
    for (const word of grammar) words.add(word)
    if (entries >= 2 && words.size >= 6) return true
  }
  return false
}

/** Remove fenced and inline code before inferring a language from prose. */
export const promptProse = (text: string): string =>
  text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ')

/**
 * The language a prompt is written in, read from its script alone (no model call): Chinese,
 * Japanese, Korean or English, or none when the prompt is empty, mixed or in another language, so
 * the caller falls back to `NOTE_LANGUAGE`. Code, fenced or inline, is skipped: it is not prose, and
 * a Chinese request that pastes an English log is still a Chinese request.
 */
export function promptLanguage(text: string): string | undefined {
  const prose = promptProse(text)
  const han = prose.match(/\p{Script=Han}/gu)?.length ?? 0
  const kana = prose.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0
  const hangul = prose.match(/\p{Script=Hangul}/gu)?.length ?? 0
  const words = prose.match(/\p{Script=Latin}+/gu) ?? []
  const cjk = han + kana + hangul
  if (cjk > 0) {
    // One CJK character carries about one Latin word's meaning; fewer than that is mixed.
    if (cjk < words.length) return undefined
    if (hangul > han + kana) return 'Korean'
    return kana > 0 ? 'Japanese' : 'Chinese'
  }
  if (words.length === 0 || /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(prose))
    return undefined
  const english = words.filter((word) => ENGLISH_WORDS.has(word.toLowerCase())).length
  return english > 0 && english * 10 >= words.length ? 'English' : undefined
}

// A unit such as μL or a title in its native script need not make an English
// handover multilingual. Keep the text intact. Only retry language detection
// when the foreign characters are sparse and the rest still reads as English.
export function summaryProseLanguage(text: string) {
  const lang = promptLanguage(text)
  if (lang) return lang
  const prose = promptProse(text)
  const other = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/gu
  const count = prose.match(other)?.length ?? 0
  if (count * 10 > (prose.match(/\p{Script=Latin}+/gu)?.length ?? 0)) return
  const latin = count ? prose.replace(other, ' ') : prose
  return (count ? promptLanguage(latin) : undefined) ?? (hasEnglishEntries(latin) ? 'English' : undefined)
}

// Only remove recognizable data. Undetermined prose is a refusal, while identifiers
// alone leave the choice open for a retained user message.
export function dataLanguage(source: string) {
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
