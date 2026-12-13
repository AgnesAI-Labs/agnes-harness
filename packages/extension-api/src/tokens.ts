// Unicode ranges commonly rendered as one glyph per character rather than composed from a small
// alphabet: CJK ideographs and their punctuation, the two Japanese syllabaries, Hangul syllables,
// and full-width forms. A four-characters-per-token divisor is calibrated on Latin script;
// applying it to these ranges silently underprices a token count by roughly half, since a real
// tokenizer spends closer to one token per one to two such characters.
const CJK_CHAR = /[　-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯가-힣]/

/**
 * Four ASCII/Latin characters to a token, roughly 1.7 CJK-range characters to a token: the estimate
 * used where no usage row has been reported yet. Counted per code point rather than assumed from
 * the string's dominant script, because a tool result or a user message commonly mixes both — a
 * file path and a Chinese comment in the same diff, for instance — and a single global divisor
 * would misprice whichever script is the minority in that particular string.
 *
 * The one token estimator: every budget counted in tokens (context window, compaction threshold,
 * task experience snapshot) uses it, so those budgets agree with each other.
 */
export function estimateTokens(text: string): number {
  return countText(text, 1.7)
}

function countText(text: string, cjkPerToken: number) {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    // JSON framing and most Latin text are below the first character in the range.
    if (ch.charCodeAt(0) >= 0x3000 && CJK_CHAR.test(ch)) cjk++
    else other++
  }
  return Math.ceil(cjk / cjkPerToken + other / 4)
}

/** Tool planning uses the denser end of the CJK range when a tool exchange
 * could exhaust the remaining window. This estimate never attests a billable bound. */
export function estimateRequestTokens(
  req: import('@agnes/protocol').RequestBody,
  purpose?: 'tool-planning',
): number {
  let images = 0
  const messages = req.messages.map((message) => ({
    ...message,
    content: message.content.map((block) => {
      if (block.type !== 'image') return block
      images++
      return { type: block.type, mimeType: block.mimeType }
    }),
  }))
  const text = JSON.stringify([req.system, messages, req.tools])
  return (purpose === 'tool-planning' ? countText(text, 1) : estimateTokens(text)) + images * 2048
}
