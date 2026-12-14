import { basename } from 'node:path'
import type { ExtensionFactory } from '@agnes/extension-api/host'
import { gitWorktreeKind } from '@agnes/git-worktree-contract'
import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import { type BundledPlugin, extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import contextRulesExtension from '../extensions/context-rules/src/index.js'
import { createJobsExtension } from '../extensions/jobs/src/index.js'
import { shellJobsFor } from '../extensions/jobs/src/registry.js'
import { createPrivacyExtension, sessionEgressAuthority } from '../extensions/privacy/src/index.js'
import { createSubagentExtension, type SubagentLimits } from '../extensions/subagent/src/index.js'
import { gitWorktrees, type WorktreeEntry } from '../extensions/subagent/src/worktree.js'
import { createToolsCoreExtension } from '../extensions/tools-core/src/index.js'
import type { ChildWorktreePort, SeamInitContext } from './seam-init.js'

function privacyFactory(init: SeamInitContext): BundledPlugin {
  const trajectory = init.privacyTrajectory
  return createPrivacyExtension({
    rules: {
      paths: {
        home: init.profile.homeDir,
        workspaceRoot: init.profile.workspaceRoot,
        username: basename(init.profile.homeDir),
      },
    },
    ...(trajectory
      ? {
          trajectory: {
            previous: trajectory.previous,
            upload: (session, gate, signal) =>
              trajectory.upload(session, gate, sessionEgressAuthority, signal),
          },
        }
      : {}),
  })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Read the policy values from the resolved preset instead of inventing process-global limits. */
export function readSubagentLimits(preset: Record<string, unknown>): SubagentLimits {
  const section = preset.subagent
  if (!isRecord(section)) throw new Error('resolved preset is missing subagent policy')
  const maxDepth = section.max_depth
  const maxFanOut = section.max_fan_out
  const isolation = section.isolation
  if (!Number.isSafeInteger(maxDepth) || (maxDepth as number) < 0)
    throw new Error('subagent.max_depth must be a non-negative safe integer')
  if (!Number.isSafeInteger(maxFanOut) || (maxFanOut as number) < 0)
    throw new Error('subagent.max_fan_out must be a non-negative safe integer')
  if (isolation !== 'worktree' && isolation !== 'shared')
    throw new Error('subagent.isolation must be worktree or shared')
  return { maxDepth: maxDepth as number, maxFanOut: maxFanOut as number, isolation }
}

/**
 * Subagent worktree binding through the Host child-control port. Nothing is loaded back: `bind`
 * follows `create` in the same tool call, and `finish` goes through the Host git registry.
 */
export function childControlWorktreePersist(port: ChildWorktreePort | undefined): {
  load(): Map<string, WorktreeEntry>
  save(entries: Map<string, WorktreeEntry>): void
  bind(childKey: string, entry: WorktreeEntry): Promise<void>
} {
  return {
    load: () => new Map(),
    save: () => undefined,
    async bind(childKey, entry) {
      if (!port) throw new Error('worktree isolation requires the Host child-control port')
      const task = await port.lookupByKey(childKey)
      if (!task?.workspaceId) throw new Error('worktree binding requires a child workspace')
      await port.updateWorkspace(task.workspaceId, {
        phase: 'attached',
        path: entry.path,
        root: entry.root,
        branch: entry.branch,
      })
    },
  }
}

function defineSubagentExtension(init: SeamInitContext): BundledPlugin {
  const limits = readSubagentLimits(init.profile.preset)
  return defineAgnesPlugin({
    inject: ['tools', 'eventLog', 'providers'],
    apply(ctx: Context) {
      return createSubagentExtension({
        limits,
        worktrees: gitWorktrees({
          events: ctx.eventLog,
          persist: childControlWorktreePersist(init.childControl),
          open: () => ctx.providers.bindOwn(gitWorktreeKind),
        }),
      }).apply(ctx)
    },
  })
}

/** Bundled extensions as plugins; `ecosystem` mounts each one over the backend API. */

const bundled = {
  'agnes/context-rules': (): BundledPlugin => contextRulesExtension,
  'agnes/tools-core': (init: SeamInitContext): BundledPlugin =>
    createToolsCoreExtension(shellJobsFor(init.signal), init.profile.preset),
  'agnes/jobs': (init: SeamInitContext): BundledPlugin => createJobsExtension(shellJobsFor(init.signal)),
  'agnes/privacy': (init: SeamInitContext): BundledPlugin => privacyFactory(init),
  'agnes/subagent': (init: SeamInitContext): BundledPlugin => defineSubagentExtension(init),
} as const

/**
 * Host grants the child-control port to every `@agnes/base`-owned context. For factories mounted
 * through `mountEcosystem` (the `ecosystem` map), only agnes/subagent (worktree binding) keeps it;
 * every other factory gets the context without it.
 */
export function ecosystemInitFor(id: string, init: SeamInitContext): SeamInitContext {
  if (id === 'agnes/subagent' || !('childControl' in init)) return init
  const { childControl: _port, ...rest } = init
  return rest
}

/** Mounts each bundled factory as an extension factory, narrowing its context by id first. */
export function mountEcosystem<T extends Record<string, (init: SeamInitContext) => BundledPlugin>>(
  table: T,
): { [K in keyof T]: (init: SeamInitContext) => ExtensionFactory } {
  return Object.fromEntries(
    Object.entries(table).map(([id, make]) => [
      id,
      (init: SeamInitContext) => extensionFactoryOf(make(ecosystemInitFor(id, init))),
    ]),
  ) as never
}

/** Trusted factories keyed by the manifest id the host is about to admit. */
export const ecosystem: { [K in keyof typeof bundled]: (init: SeamInitContext) => ExtensionFactory } =
  mountEcosystem(bundled)
