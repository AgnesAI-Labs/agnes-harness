import type { OpContext, Operation, PromptSection } from '@agnes/core'
import { loadPrompt, renderPersona, sectionOrder } from '../../prompts/sections.js'
import {
  commandIsolationFact,
  type EnvironmentFacts,
  type RuntimeSnapshotFacts,
  renderEnvironment,
  renderTools,
} from './environment.js'
import { createSdkRenderer } from './sdk/memo.js'
import { renderTypeScript } from './sdk/render-typescript.js'

/**
 * The slice of the assembly's dependency bundle this operation reads, declared structurally. The
 * bundle itself is the host's type and this package sits below the host, so naming the fields it
 * uses is the only way to take them; a host bundle satisfies this shape without knowing it exists.
 *
 * Only the platform is taken. Everything else the section states is per-session or per-request and
 * is read off the operation context at the moment the request is assembled, so it cannot be a value
 * captured once at startup and then reported for the rest of the process's life.
 */
export type PromptDeps = {
  adapters: {
    shell?: Readonly<{ description: string }>
    platform: {
      shell(): string
      snapshot(): { os: string; arch: string }
      /** The operating system release, when the adapter reports one. */
      release?(): string
      capability(id: string): { level: string }
    }
  }
}

const SOURCE = '@agnes/code'
/** The one capability the environment section quotes: whether this OS can enforce a sandbox. */
const SANDBOX = 'sandbox.l1'

/** Orders come from the frozen table, so a section this package invented has no order and throws. */
function section(id: string, text: string): PromptSection {
  return {
    id,
    order: sectionOrder(id),
    text,
    source:
      id === 'persona' || id.endsWith('doctrine') || id === 'channel-style'
        ? `${SOURCE}/prompts/${id}.md`
        : SOURCE,
  }
}

export function environmentFacts(ctx: OpContext, deps: PromptDeps): EnvironmentFacts {
  const platform = deps.adapters.platform
  const os = platform.snapshot()
  return {
    agnesVersion: ctx.session.d.agnesVersion ?? '0.0.0',
    platform: `${os.os}-${os.arch}`,
    shell: deps.adapters.shell?.description ?? platform.shell(),
  }
}

/** The counterpart request-scoped facts, built off the same ctx — see RuntimeSnapshotFacts. */
export function runtimeSnapshotFacts(ctx: OpContext, deps: PromptDeps): RuntimeSnapshotFacts {
  const platform = deps.adapters.platform
  const extras = ctx.session.d.extraDirectories
  // The session's own sandbox answer, read now: one Host serves sessions under different boundaries.
  const policy = ctx.preset.approval.policy
  const commandIsolation = commandIsolationFact({
    enforcement: ctx.session.d.runtime.enforcement(),
    access:
      policy === 'read-only' ? 'read-only' : policy === 'full-access' ? 'full-access' : 'workspace-write',
    os: platform.snapshot().os,
  })
  return {
    // Use the session clock so replay and a fixed-clock test retain their original UTC date.
    date: new Date(ctx.session.d.clock()).toISOString().slice(0, 10),
    sessionKey: ctx.session.key,
    model: ctx.model.model,
    route: ctx.model.route,
    slot: ctx.model.slot,
    preset: ctx.preset.name,
    disclosure: ctx.preset.disclosure,
    enforcement: platform.capability(SANDBOX).level,
    cwd: ctx.session.d.cwd,
    // Paths only, never contents; omitted when empty so sessions without extras stay byte-identical.
    ...(extras?.length ? { extraDirectories: [...extras].sort() } : {}),
    ...(commandIsolation ? { commandIsolation } : {}),
  }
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
export function harnessFacts(ctx: OpContext, deps: PromptDeps): Record<string, string> {
  const { os, arch } = deps.adapters.platform.snapshot()
  const policy = ctx.preset.approval.policy
  return {
    workspace: ctx.session.d.cwd,
    platform: platformText(os, arch, deps.adapters.platform.release?.()),
    sandbox: sandboxText({
      // The session's own sandbox answer, read now: one Host serves sessions under different boundaries.
      enforcement: ctx.session.d.runtime.enforcement(),
      access:
        policy === 'read-only' ? 'read-only' : policy === 'full-access' ? 'full-access' : 'workspace-write',
    }),
  }
}

/**
 * Builds the contribution that puts this package's prompt into the request. It has no
 * before-inference effects and can be composed against a frozen primary request.
 */
export function createPromptOperation(deps: PromptDeps): Operation {
  const sdk = createSdkRenderer({})
  return {
    name: 'code:prompts',
    slot: 'core',
    order: 10,
    replay: 'safe',
    // This operation exists for contribute(). It claims no work of its own, so it reports itself
    // applicable and does nothing when run.
    applicable: async () => 'applied',
    run: async () => ({}),
    /**
     * Splits what this package tells the model into two channels, not one: text that stays the same
     * for the whole session goes into promptSections, and the facts that can differ from one request
     * to the next request or another session — date, session key, model, preset, disclosure, cwd,
     * and enforcement — go into runtimeContext, rendered as a tail message rather
     * than folding into system. Disclosure decides which sections apply, and the rule throughout is
     * that a section is contributed only where what it describes is actually present — a prompt
     * naming a tool the model was not offered is worse than a prompt that is short.
     */
    contribute(ctx: OpContext) {
      const declared = ctx.preset.model?.promptSections
      if (declared?.length === 0) return { promptSections: [] }
      const sections = [
        section('persona', renderPersona()),
        section(
          'environment',
          renderEnvironment(environmentFacts(ctx, deps)) +
            (deps.adapters.platform.shell() === 'powershell'
              ? '\n\n' + loadPrompt('environment-powershell')
              : ''),
        ),
      ]
      // Keep the standard working rules, but do not teach discovery on the closed tool set.
      const direct = declared?.includes('tools-direct')
      if (direct) {
        const guide = declared?.includes('tools-direct-short') ? 'tools-direct-short' : 'tools-direct'
        const text = ctx.disclosed.length ? loadPrompt(guide) : renderTools([])
        sections.push(section('tools-direct', text))
        if (ctx.disclosed.includes('shell') && !ctx.disclosed.includes('job_kill'))
          sections.push(
            section(
              'shell-foreground',
              'Prefer foreground commands. Before starting work that must continue in the background, ensure you can check its state and stop it safely with the tools available.',
            ),
          )
      } else sections.push(section('tools-available', renderTools(ctx.disclosed)))
      // The code preset offers run_code alone, and the general working rules are written for an
      // agent that edits and runs things directly.
      if (ctx.preset.disclosure !== 'code' && (!direct || ctx.disclosed.length))
        sections.push(
          section(
            'coding-doctrine',
            ctx.preset.tools?.logicalChanges
              ? loadPrompt('coding-doctrine').replace(
                  '- Read the file before editing it.',
                  '- Read the file before editing it.\n- Make one logical change at a time; it may span several edits or files. Verify the change as a unit before moving on. Prefer the smallest change that works. Independent reads, searches and checks can be issued together in one reply.',
                )
              : loadPrompt('coding-doctrine'),
          ),
        )
      if (declared?.includes('delivery-check') && ctx.disclosed.length) {
        const text = loadPrompt('delivery-check')
        if (text) sections.push(section('delivery-check', text))
      }
      // Keyed on the tool actually being offered rather than on the preset asking for it: the whole
      // section is instructions for calling run_code, and a session assembled without that tool
      // would be told how to use something it does not have.
      if (ctx.disclosed.includes('run_code'))
        sections.push(section('code-doctrine', loadPrompt('code-doctrine')))
      if (ctx.preset.disclosure !== 'standard' && ctx.disclosed.includes('run_code'))
        sections.push(
          section(
            'tools:sdk',
            ctx.preset.codeRuntime?.language === 'typescript'
              ? renderTypeScript(ctx.snapshot.defs)
              : sdk.render(ctx.snapshot),
          ),
        )
      if (declared?.includes('channel-style'))
        sections.push(section('channel-style', loadPrompt('channel-style')))
      const kept = declared
        ? sections.filter((s) => declared.includes(s.id) || s.id === 'tools:sdk')
        : sections
      // Bench switches that ask for a section: each is placed by its registered order, and because
      // a switch asks for it, a preset's own section list does not filter it out. `spec-fidelity`
      // and `spec-fidelity-2` are two wordings of one section; the second wins when a preset names
      // both. `delivery-check-2` sends a second wording of the delivery check, in place of the
      // first when the preset's list also names that section. No section is ever sent twice.
      const tweaks = ctx.preset.tools?.evalTweaks
      const wording = tweaks?.includes('spec-fidelity-2')
        ? 'spec-fidelity-2'
        : tweaks?.includes('spec-fidelity')
          ? 'spec-fidelity'
          : undefined
      const asked = ctx.disclosed.length
        ? [
            ...(tweaks?.includes('delivery-check-2')
              ? [section('delivery-check', loadPrompt('delivery-check-2'))]
              : []),
            ...(wording ? [section('spec-fidelity', loadPrompt(wording))] : []),
          ]
        : []
      const placed = asked.reduce((list, extra) => {
        const rest = list.filter((s) => s.id !== extra.id)
        const at = rest.findIndex((s) => s.order > extra.order)
        return at < 0 ? [...rest, extra] : [...rest.slice(0, at), extra, ...rest.slice(at)]
      }, kept)
      return {
        promptSections: placed,
        // Bench switch `minimal-harness`: Core states these as session-context entries instead of
        // sending the runtime snapshot.
        runtimeContext: ctx.preset.tools?.evalTweaks?.includes('minimal-harness')
          ? { harness: harnessFacts(ctx, deps) }
          : { environment: runtimeSnapshotFacts(ctx, deps) },
      }
    },
  }
}
