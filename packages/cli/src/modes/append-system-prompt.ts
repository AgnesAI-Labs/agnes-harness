import { parseSystemPromptAppend, SYSTEM_PROMPT_APPEND_MAX } from '@agnes/protocol/command-line'
import { CommandError, UsageError } from '../errors.js'
import type { ParsedArgs } from '../types.js'
import { readFlagFile } from './flag-file.js'

/** Flag combinations that make no sense; parsed arguments only, so `--help` stays light. */
export function refuseAppendSystemPromptMisuse(p: ParsedArgs): void {
  const text = p.appendSystemPrompt !== undefined
  const file = p.appendSystemPromptFile !== undefined
  if (text && file)
    throw new UsageError('--append-system-prompt and --append-system-prompt-file are mutually exclusive')
  if (!text && !file) return
  if (p.agent)
    throw new UsageError(
      '--agent cannot be combined with --append-system-prompt or --append-system-prompt-file',
    )
  if (p.continue || p.resume !== undefined || p.command === 'resume')
    throw new UsageError(
      '--append-system-prompt applies only to a new session; a resumed session keeps its pinned prompt',
    )
}

/**
 * The text `--append-system-prompt` / `--append-system-prompt-file` add to a NEW session's prompt.
 * A file is read on the client's own machine, and never through a symlink.
 */
export async function resolveAppendSystemPrompt(p: ParsedArgs, cwd: string): Promise<string | undefined> {
  if (p.appendSystemPrompt === undefined && p.appendSystemPromptFile === undefined) return undefined
  let text = p.appendSystemPrompt
  if (p.appendSystemPromptFile !== undefined) {
    const flag = '--append-system-prompt-file'
    text = (
      await readFlagFile(flag, p.appendSystemPromptFile, cwd, {
        maxBytes: SYSTEM_PROMPT_APPEND_MAX,
        tooLong: tooLong(flag),
      })
    ).replace(/\r\n/g, '\n')
  }
  try {
    return parseSystemPromptAppend(text)
  } catch {
    const flag =
      p.appendSystemPromptFile === undefined ? '--append-system-prompt' : '--append-system-prompt-file'
    throw new UsageError(
      text && text.length <= SYSTEM_PROMPT_APPEND_MAX
        ? `${flag} must not contain NUL`
        : text
          ? tooLong(flag)
          : `${flag} is empty`,
    )
  }
}

const tooLong = (flag: string): string => `${flag} is over the ${SYSTEM_PROMPT_APPEND_MAX / 1024} KiB limit`

/**
 * An older daemon ignores the unknown `session/new` field, which would run the session without the
 * text and say nothing. Read the session's own prompt back before anything is sent; on any doubt the
 * caller must not send the first prompt.
 */
export async function verifyAppendApplied(
  client: {
    systemPrompt: { get(input: { sessionId: string }): Promise<{ sections: readonly { text: string }[] }> }
  },
  sessionId: string,
  text: string,
): Promise<void> {
  const snapshot = await client.systemPrompt.get({ sessionId }).catch(() => undefined)
  if (!snapshot?.sections.some((section) => section.text.includes(text)))
    throw new CommandError(
      'the daemon did not apply the appended system prompt (an older daemon ignores it); no prompt was sent',
    )
}
