// A whole line that stands in for content the model chose not to write out, such as
// "// ... existing code ..." or "# rest of the file unchanged". Only a line that is nothing else
// counts: prose or code that merely mentions the rest of something is left alone, and so is a bare
// ellipsis, which is ordinary syntax in several languages.
const COMMENT_OPEN = /^(?:#+|\/\/+|\/\*+|<!--|--|;+|\*)\s*/
const COMMENT_CLOSE = /\s*(?:\*+\/|-->)$/
const ELLIPSIS = /^(?:\.{3,}|…)\s*|\s*(?:\.{3,}|…)$/g
const SUBJECT = String.raw`(?:(?:the\s+)?(?:rest|remainder)\s+of\s+(?:the\s+|this\s+)?(?:file|code|content|function|class|implementation|method)|(?:the\s+)?(?:rest|remainder)|(?:existing|previous|remaining|other)\s+(?:code|content|lines|methods|functions|implementation|imports))`
const STATE = String.raw`(?:\s+(?:is\s+|are\s+|remains?\s+|stays?\s+)?(?:unchanged|omitted|as\s+before|the\s+same|goes\s+here|here))`
const WORDS = new RegExp(`^\\(?${SUBJECT}${STATE}?\\)?$`, 'i')
const STATED = new RegExp(`(?:\\sof\\s.*|${STATE})\\)?$`, 'i')
const CJK = /^(?:其余|剩余|其他|以下)(?:部分|代码|内容)?(?:保持)?(?:不变|省略|同上|略)$/

/**
 * The 1-based number and text of the first line that is a placeholder for omitted content. A line
 * the file being replaced already carries is not one: the file is about such lines.
 */
export function omissionPlaceholder(
  oldText: string,
  newText: string,
): { line: number; text: string } | undefined {
  const before = new Set(oldText.split('\n').map((line) => line.trim()))
  for (const [i, raw] of newText.split('\n').entries()) {
    const line = raw.trim()
    if (line.length < 4 || line.length > 120 || before.has(line)) continue
    const bare = line.replace(COMMENT_OPEN, '').replace(COMMENT_CLOSE, '')
    const core = bare.replace(ELLIPSIS, '')
    const marked = core !== bare
    if (CJK.test(core) || (WORDS.test(core) && (marked || STATED.test(core))))
      return { line: i + 1, text: line }
  }
  return undefined
}
