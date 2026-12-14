/**
 * The text blocks of a rendered harness message as its row stores them: the `<harness kind="...">`
 * tag the renderer puts around the body is taken off the first and the last block.
 */
export const harnessBody = (texts: readonly string[]): string[] =>
  texts.map((text, i) => {
    let body = text
    if (i === 0) body = body.replace(/^<harness kind="[a-z]+"[^>]*>\n/, '')
    if (i === texts.length - 1) body = body.replace(/\n<\/harness>$/, '')
    return body
  })
