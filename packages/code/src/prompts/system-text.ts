import { readFileSync } from 'node:fs'

/** Replaced with the package's prompt files by the CLI builds. */
declare const AGNES_CODE_PROMPT_TEXTS: Readonly<Record<string, string>> | undefined

/**
 * The system prompt: `prompts/system.md`, byte for byte. Nothing is filled in, stripped or trimmed,
 * so the text every session sends is the text in the file.
 */
export function loadSystemPrompt(): string {
  if (typeof AGNES_CODE_PROMPT_TEXTS !== 'undefined') {
    const text = AGNES_CODE_PROMPT_TEXTS.system
    if (text === undefined) throw new Error('missing bundled system prompt')
    return text
  }
  return readFileSync(new URL('../../prompts/system.md', import.meta.url), 'utf8')
}
