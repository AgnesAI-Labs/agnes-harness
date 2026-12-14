import type { WorkspaceInvocationView } from '@agnes/core'
import type { PublicationDispatch } from '@agnes/host-common/publication-dispatch'
import type { WorkspaceInvocationResolver } from '@agnes/host-infrastructure/workspace-invocation-resolver'
import type { SkillRuntimeInput } from './skills.js'

/** Adds the Host-owned per-session workspace lease boundary to a resource generation snapshot. */
export function bindSkillRuntimeToWorkspace(
  runtime: SkillRuntimeInput,
  workspaceInvocationFor: WorkspaceInvocationResolver,
  publication?: PublicationDispatch,
): SkillRuntimeInput & Required<Pick<SkillRuntimeInput, 'runInWorkspace'>> {
  return Object.freeze({
    ...runtime,
    runInWorkspace: <T>(sessionKey: string, invoke: () => Promise<T>): Promise<T> => {
      const port = workspaceInvocationFor(sessionKey)
      const handler = (view: WorkspaceInvocationView) =>
        runtime.scopeWorkspace ? runtime.scopeWorkspace(view.root, sessionKey, invoke) : invoke()
      return publication ? publication.workspace(() => ({ port, handler })) : port.run(handler)
    },
  })
}
