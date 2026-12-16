import { dirname } from 'node:path'
import { hasChildControl, type SeamImplementations, skillCatalogWindow } from '@agnes/core'
import type { PackageModule, SeamInitContext } from '@agnes/host-extensions/assemble/packages'
import { bindSkillRuntimeToWorkspace } from '@agnes/host-extensions/resources/skill-preload'
import type { SkillRuntimeInput } from '@agnes/host-extensions/resources/skills'
import { createConfigurationService } from '@agnes/host-infrastructure'
import type { ComputerUseHost } from '../computer-use/index.js'
import { MediaService } from '../media/media-service.js'
import type { AssemblyContext } from './context.js'
import type { PackageSet } from './packages.js'
import type { ProcessServices } from './process-services.js'
import { createRefinementHost } from './refinement.js'
import type { SeamContexts } from './seam-contexts.js'
import type { SkillState } from './skills.js'
import { trustedHookCommands } from './trusted-hooks.js'

/**
 * What a bundled extension's factory is handed: the seam init context plus the few
 * host-held capabilities its id and owner are granted.
 */
export function createEcosystemContexts(
  ctx: AssemblyContext,
  proc: ProcessServices,
  seamContexts: SeamContexts,
  skillState: SkillState,
  computerUse: ComputerUseHost,
  seams: SeamImplementations,
  pkgs: PackageSet,
) {
  const { deps, workspaceRoot, workspaceInvocationFor } = ctx
  const { publicationDispatch } = ctx.gates
  const { adapters } = proc
  const { baseContext } = seamContexts
  const sessionTasks: { current?: SeamInitContext['sessionTasks'] } = {}
  const privacyTrajectory: { current?: SeamInitContext['privacyTrajectory'] } = {}
  const storage = adapters.storage
  // Only the two primary-key calls subagent worktree binding needs, never the whole store. Like
  // sessionTasks it goes to every @agnes/base-owned context; Base's ecosystem map strips it from
  // every factory but agnes/subagent, while the MCP server rows and the isolated hooks-runner
  // preparation receive it unnarrowed and do not read it.
  const childControl =
    hasChildControl(storage) && storage.updateWorkspace
      ? Object.freeze({
          lookupByKey: storage.lookupByKey.bind(storage),
          updateWorkspace: storage.updateWorkspace.bind(storage),
        })
      : undefined
  // The profile's refinement switch (the file the settings RPC writes), read live; Core decides per
  // session, as it opens, whether it runs task experience (see createRefinementHost).
  const refinement = createRefinementHost(ctx.dataDir, ctx.profile.name, ctx.clock, {
    // The home memory is opened with (kernel-stage): user memory and its registry live there.
    home: dirname(dirname(deps.profileDir)),
    skills: () => skillState.discovery,
    ...(deps.refinementSave ? { refinementSave: deps.refinementSave } : {}),
  })
  const home = dirname(dirname(deps.profileDir))
  const mediaPort =
    deps.mediaProvider ??
    new MediaService({
      configuration: createConfigurationService({ home, profile: ctx.profile.name }),
    }).asPort()
  const hookCommands =
    adapters.platform.os === 'win32'
      ? trustedHookCommands(ctx.profile.commandHooks, workspaceRoot, adapters.platform.fs())
      : undefined
  const buildEcosystemContext = (
    owner: string,
    extensionId: string,
    resources: Readonly<{ skillResources?: SkillRuntimeInput }> = deps,
    liveResources?: readonly string[],
    identity?: PackageModule,
  ): SeamInitContext => {
    const grant = pkgs.grants.extension(owner, extensionId, identity)
    const skills = resources.skillResources
      ? bindSkillRuntimeToWorkspace(resources.skillResources, workspaceInvocationFor, publicationDispatch)
      : undefined
    return {
      ...baseContext(owner),
      sandbox: seams.sandbox,
      ...(grant.sessionTasks && sessionTasks.current ? { sessionTasks: sessionTasks.current } : {}),
      ...(grant.childControl && childControl ? { childControl } : {}),
      ...(grant.searchProvider && deps.searchProvider ? { searchProvider: deps.searchProvider } : {}),
      ...(grant.mediaProvider ? { mediaProvider: mediaPort } : {}),
      ...(grant.trustedHookCommands && hookCommands ? { trustedHookCommands: hookCommands } : {}),
      ...(liveResources?.includes('skills') && skills
        ? {
            skillResources: Object.freeze({
              ...skills,
              catalog: async (key: string, visible: readonly string[]) => {
                const session = ctx.live.kernel.peek()?.get(key)
                if (!session || session.closingOrClosed) return
                return skillState.usage.catalog(skillCatalogWindow(session), visible)
              },
              used: skillState.usage.used,
            }),
          }
        : {}),
      ...(grant.skillDiscovery ? { skillDiscovery: skillState.discovery } : {}),
      ...(grant.refinementSettings ? { refinementRuns: (planner) => refinement.connect(planner) } : {}),
      ...(grant.taskScope
        ? { provideTaskScope: (source) => refinement.provideTaskScope(extensionId, source) }
        : {}),
      ...(grant.workflowRuns
        ? { provideWorkflowRuns: (source) => refinement.provideWorkflowRuns(extensionId, source) }
        : {}),
      ...(grant.privacyTrajectory && privacyTrajectory.current
        ? { privacyTrajectory: privacyTrajectory.current }
        : {}),
      ...computerUse.extensionContext(grant),
    }
  }
  const ecosystemContext = (owner: string, extensionId: string): SeamInitContext =>
    buildEcosystemContext(owner, extensionId, deps, undefined, pkgs.modules.get(owner))
  return { buildEcosystemContext, ecosystemContext, privacyTrajectory, sessionTasks, refinement }
}
