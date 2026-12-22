import { CoreError } from '@agnes/core-common/types'

// Same BMP ranges and weights as the public estimateTokens algorithm.
const CJK_CHAR = /[　-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯가-힣]/

/** Count UTF-8 without retaining model text or allocating an encoded copy of a delta. */
export class PrivateDraftSize {
  private bytes = 0
  private readonly high = new Set<string>()

  private cjk = 0
  private other = 0
  get estimatedTokens() {
    return Math.ceil(this.cjk / 1.7 + this.other / 4)
  }

  add(stream: string, delta: string) {
    if (!delta.length) return
    let i = 0
    if (this.high.delete(stream)) {
      const low = delta.charCodeAt(0)
      if (low >= 0xdc00 && low <= 0xdfff) {
        this.bytes += 4
        i++
      } else this.bytes += 3
    }
    for (; i < delta.length; i++) {
      if (CJK_CHAR.test(delta.charAt(i))) this.cjk++
      else this.other++
      const code = delta.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff && i + 1 === delta.length) this.high.add(stream)
      else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        delta.charCodeAt(i + 1) >= 0xdc00 &&
        delta.charCodeAt(i + 1) <= 0xdfff
      ) {
        this.bytes += 4
        i++
      } else this.bytes += code < 128 ? 1 : code < 2048 ? 2 : 3
    }
    this.check()
  }

  finish() {
    this.check()
  }
  private check() {
    if (this.bytes + 3 * this.high.size > 65536)
      throw new CoreError('E_ENVELOPE', 'Action response exceeded the verification limit.')
  }
}
