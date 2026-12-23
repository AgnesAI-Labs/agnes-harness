import { proposedText } from './independent-work.js'

// Derive spellings from the visible request. Do not infer any language-specific
// commands or rewrite files. All excerpts go through requestNotes.quotedData.
export function literalCommands(request: string) {
  if (!/\b(?:allowed|permitted|literal|exact)\s+(?:commands?|syntax|tokens?)\b/i.test(request)) return
  const words = new Set(request.split(/[\s`'"(),.]+/))
  const forms = new Map<string, string>()
  for (const word of words) {
    const short = word.slice(1)
    if (/^[^\w\s]{1,3}\w[\w!?-]{0,62}$/.test(word) && !words.has(short)) forms.set(short, word)
  }
  if (forms.size) return forms
}

// Restrict a quoted body to the named file on the same instruction line.
// Quotes inside a longer request for prose or styled markup are insufficient.
export function literalBodies(request: string) {
  const bodies = new Map<string, string>()
  for (const match of request.matchAll(
    /\b(?:contents?|response body)\s*:\s*(["'])([^\n<>]{1,512}?)\1[ \t]*(?=\r?$)/gim,
  )) {
    const line = request.slice(request.lastIndexOf('\n', match.index) + 1, match.index)
    if (/\b(?:wrap|include|styled?|template|markup)\b/i.test(line)) continue
    const file = line.match(/[\w.-]{1,160}\.\w{1,16}\b/g)?.at(-1)
    if (file && match[2]) bodies.set(file, match[2])
  }
  if (bodies.size) return bodies
}

export function literalDifferences(
  commands: ReturnType<typeof literalCommands>,
  bodies: ReturnType<typeof literalBodies>,
  name: string,
  args: unknown,
): string[] {
  if ((!commands && !bodies) || !args || typeof args !== 'object') return []
  const input = args as Record<string, unknown>
  const file = typeof input.path === 'string' ? input.path.split(/[\\/]/).pop() : undefined
  const issues: string[] = []
  const source = name === 'shell' ? 'Shell input' : name === 'edit' ? 'Replacement' : 'File'
  for (const text of proposedText(name, input)) {
    if (typeof text !== 'string' || text.length > 65536) continue
    const body = name === 'write' && file && bodies?.get(file)
    if (body && text.trim() !== body && text.includes(body))
      issues.push(`${file}: the quoted content is only a substring of the proposed body.`)
    if (!commands) continue
    if (name === 'shell' && !/(?:>>?\s*[^\s<>]+\s*<<|\bopen\([^\n,]+,\s*["'][wax])/.test(text)) continue
    for (const [i, line] of text.split('\n').entries()) {
      const head = line.trim().split(/\s/, 1)[0]
      const required = head && commands.get(head)
      if (required)
        issues.push(
          `${source} line ${i + 1}: found ${JSON.stringify(head)}, requested ${JSON.stringify(required)}.`,
        )
      if (issues.length >= 6) return issues
    }
  }
  return issues
}
