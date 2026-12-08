// Unicode ranges commonly rendered as one glyph per character rather than composed from a small
// alphabet: CJK ideographs and their punctuation, the two Japanese syllabaries, Hangul syllables,
// and full-width forms. A four-characters-per-token divisor is calibrated on Latin script;
// applying it to these ranges silently underprices a token count by roughly half, since a real
// tokenizer spends closer to one token per one to two such characters.
const CJK_CHAR = /[　-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯가-힣]/

/** Accumulates the shared token estimate without retaining model output. */
export class TokenEstimate {
  private cjk = 0
  private other = 0

  countCodePoint(ch: string) {
    if (CJK_CHAR.test(ch)) this.cjk++
    else this.other++
  }

  get tokens() {
    return Math.ceil(this.cjk / 1.7 + this.other / 4)
  }
}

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
  const estimate = new TokenEstimate()
  for (const ch of text) estimate.countCodePoint(ch)
  return estimate.tokens
}
