import { basename, join } from 'node:path'
import { allocateTaskId, deliverTaskReport } from '@agnes/core'
import type { ExtensionFactory } from '@agnes/extension-api/host'
import { type BundledPlugin, extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import contextRulesExtension from '../extensions/context-rules/src/index.js'
import { createJobsExtension, taskReport } from '../extensions/jobs/src/index.js'
import { shellJobsFor } from '../extensions/jobs/src/registry.js'
import { createPrivacyExtension, sessionEgressAuthority } from '../extensions/privacy/src/index.js'
import subagentExtension, { stopChildAgent } from '../extensions/subagent/src/index.js'
import { createToolsCoreExtension } from '../extensions/tools-core/src/index.js'
import type { SeamInitContext } from './seam-init.js'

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

/**
 * The registry both command extensions share. Command output is kept under the data directory's
 * `tmp`, which the workspace policy lets file tools and sandboxed commands read.
 */
const sessionJobs = (init: SeamInitContext) => {
  const jobs = shellJobsFor(init.signal, join(init.profile.dataDir, 'tmp', 'sessions'))
  // Commands and child agents share the session's one task-id sequence.
  jobs.nextTaskId = allocateTaskId
  // A background command's end is told to its session as a task report.
  jobs.onTaskEnd = (session, job) =>
    deliverTaskReport(session, { source: 'agnes/jobs', commandId: `task:${job.id}`, ...taskReport(job) })
  return jobs
}

/** Bundled extensions as plugins; `ecosystem` mounts each one over the backend API. */

const bundled = {
  'agnes/context-rules': (): BundledPlugin => contextRulesExtension,
  'agnes/tools-core': (init: SeamInitContext): BundledPlugin => createToolsCoreExtension(sessionJobs(init)),
  'agnes/jobs': (init: SeamInitContext): BundledPlugin =>
    createJobsExtension(sessionJobs(init), stopChildAgent),
  'agnes/privacy': (init: SeamInitContext): BundledPlugin => privacyFactory(init),
  'agnes/subagent': (): BundledPlugin => subagentExtension,
} as const

/**
 * Host grants the child-control port to every `@agnes/base`-owned context. No factory mounted
 * through `mountEcosystem` (the `ecosystem` map) uses it, so each gets the context without it.
 */
export function ecosystemInitFor(init: SeamInitContext): SeamInitContext {
  if (!('childControl' in init)) return init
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
      (init: SeamInitContext) => extensionFactoryOf(make(ecosystemInitFor(init))),
    ]),
  ) as never
}

/** Trusted factories keyed by the manifest id the host is about to admit. */
export const ecosystem: { [K in keyof typeof bundled]: (init: SeamInitContext) => ExtensionFactory } =
  mountEcosystem(bundled)
