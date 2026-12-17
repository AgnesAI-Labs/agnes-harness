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
  if (p.keepBackgroundJobs && (!p.print || p.standalone || p.ephemeral || p.command))
    throw new UsageError(
      '--keep-background-jobs requires a daemon-backed print session (-p or --mode text/json/stream-json)',
    )
  if (p.promptFile !== undefined && p.prompt !== undefined)
    throw new UsageError('--prompt and --prompt-file are mutually exclusive')
  if (p.promptFile !== undefined && p.command && p.command !== 'resume')
    throw new UsageError('--prompt-file is supported only with -p')
  refuseToolFilterElsewhere(p)
  refusePrivateHostFlags(p)
  refuseAppendSystemPromptMisuse(p)
}
