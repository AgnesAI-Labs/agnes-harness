import type { ContextEntry, OpContext, Operation } from '@agnes/core'

/**
 * The slice of the assembly's dependency bundle this operation reads, declared structurally. The
 * bundle itself is the host's type and this package sits below the host, so naming the fields it
 * uses is the only way to take them; a host bundle satisfies this shape without knowing it exists.
 */
export type PromptDeps = {
  adapters: { platform: { snapshot(): { os: string; arch: string; release?: string } } }
}

const OS_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macOS (Darwin',
  linux: 'Linux',
  win32: 'Windows',
}

/** `macOS (Darwin 27.2.0), arm64`, `Linux 6.8.0, x64`: the system the session's commands run on. */
export function platformText(os: string, arch: string, release?: string): string {
  const name = OS_NAMES[os] ?? os
  const version = release ? ` ${release}` : ''
  const close = name.includes('(') ? ')' : ''
  return `${name}${version}${close}, ${arch}`
}

/**
 * One line on what confines the session: `off` under full access, otherwise the limit and whether
 * the operating system enforces it on commands.
 */
export function sandboxText(input: {
  access: 'read-only' | 'workspace-write' | 'full-access'
  enforcement: Readonly<{ level: string; scope: readonly string[] }>
}): string {
  if (input.access === 'full-access') return 'off'
  const limit = input.access === 'read-only' ? 'read-only, no writes' : 'writes limited to the workspace'
  const { level, scope } = input.enforcement
  if (level === 'none' || !scope.includes('file')) return `${limit}; not enforced on shell commands here`
  return scope.includes('network') ? `${limit}, network off` : limit
}

/** The session facts this package knows: where it works, on what system, under what confinement. */
function sessionEntries(ctx: OpContext, deps: PromptDeps): ContextEntry[] {
  const { os, arch, release } = deps.adapters.platform.snapshot()
  const policy = ctx.preset.approval.policy
  return [
    { name: 'workspace', text: ctx.session.d.cwd },
    { name: 'platform', text: platformText(os, arch, release) },
    {
      name: 'sandbox',
      text: sandboxText({
        // The session's own sandbox answer, read now: one Host serves sessions under different boundaries.
        enforcement: ctx.session.d.runtime.enforcement(),
        access:
          policy === 'read-only' ? 'read-only' : policy === 'full-access' ? 'full-access' : 'workspace-write',
      }),
    },
  ]
}

/** Contributes the session facts above to each request's context; it has no effects of its own. */
export function createPromptOperation(deps: PromptDeps): Operation {
  return {
    name: 'code:prompts',
    slot: 'core',
    order: 10,
    replay: 'safe',
    applicable: async () => 'applied',
    run: async () => ({}),
    contribute: (ctx: OpContext) => ({ contextEntries: sessionEntries(ctx, deps) }),
  }
}
