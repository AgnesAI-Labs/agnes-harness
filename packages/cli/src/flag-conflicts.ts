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
  refuseToolFilterElsewhere(p)
  refusePrivateHostFlags(p)
  refuseAppendSystemPromptMisuse(p)
  if (p.since !== undefined && !(p.command === 'stats' && p.positional[0] === 'cache'))
    throw new UsageError('--since is supported only by stats cache')
  if (p.steer && p.command !== 'queue') throw new UsageError('--steer is supported only by queue')
  if (p.continue && p.resume !== undefined)
    throw new UsageError('--continue and --resume are mutually exclusive')
  if (p.dataDir !== undefined && !(p.command === 'computer-use' && p.positional[0] === 'rescue'))
    throw new UsageError('--data-dir is supported only by computer-use rescue')
  if (
    p.probe &&
    !(
      p.command === 'doctor' &&
      (p.positional.length === 0 || (p.positional[0] === 'provider' && p.positional.length === 1))
    )
  )
    throw new UsageError('--probe is supported only by doctor or doctor provider')
}
