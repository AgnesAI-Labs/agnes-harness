import { UsageError } from './errors.js'
import { refuseAppendSystemPromptMisuse } from './modes/append-system-prompt.js'
import { refusePrivateHostFlags } from './private-host-flags.js'
import { refuseToolFilterElsewhere } from './tool-filter.js'
import type { ParsedArgs } from './types.js'

export const HOST_LIFETIME_FLAGS = {
  '--ephemeral': 'ephemeral',
  '--standalone': 'standalone',
  '--keep-background-jobs': 'keepBackgroundJobs',
} as const

/** Flag combinations that make no sense, refused by name before anything starts. */
export function refuseFlagConflicts(p: ParsedArgs): void {
  if (p.keepBackgroundJobs && (!p.print || p.ephemeral || p.command))
    throw new UsageError(
      '--keep-background-jobs requires a print session (-p or --mode text/json/stream-json) on the daemon or with --standalone, not --ephemeral',
    )
  // It drops a question to a person, so the caller has to name the unattended, private run it is for.
  if (p.allowBulkDelete && !(p.print && p.standalone && p.permission === 'full-access' && !p.command))
    throw new UsageError(
      '--allow-bulk-delete requires -p with --standalone and --permission full-access: it lets bulk deletions run with nobody to approve them',
    )
  if (p.promptFile !== undefined && p.prompt !== undefined)
    throw new UsageError('--prompt and --prompt-file are mutually exclusive')
  if (p.promptFile !== undefined && p.command && p.command !== 'resume')
    throw new UsageError('--prompt-file is supported only with -p')
  refuseToolFilterElsewhere(p)
  refusePrivateHostFlags(p)
  refuseAppendSystemPromptMisuse(p)
  if (p.since !== undefined && !(p.command === 'stats' && p.positional[0] === 'cache'))
    throw new UsageError('--since is supported only by stats cache')
  if (p.steer && p.command !== 'queue') throw new UsageError('--steer is supported only by queue')
  if (p.continue && p.resume !== undefined)
    throw new UsageError('--continue and --resume are mutually exclusive')
  if (
    p.probe &&
    !(
      p.command === 'doctor' &&
      (p.positional.length === 0 || (p.positional[0] === 'provider' && p.positional.length === 1))
    )
  )
    throw new UsageError('--probe is supported only by doctor or doctor provider')
}
