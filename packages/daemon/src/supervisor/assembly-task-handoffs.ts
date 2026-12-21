import type { ClientModuleHandoffRequest } from '@agnes/daemon-admin/packages/index'
import type { JobsRepo } from '@agnes/daemon-foundation/jobs/repo'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { TaskHandoffs } from '@agnes/daemon-foundation/storage/task-handoffs'
import type { CommandQueue } from '@agnes/daemon-rpc/local/command-queue'
import { createSessionInternal, type LocalContext } from '@agnes/daemon-rpc/local/methods/acp'
import type { Host } from '@agnes/host'
import { rpcError } from '@agnes/protocol'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import type { WorkersState } from './assembly-workers.js'
import { newSessionActorResolver } from './new-session-actor.js'
import { type ClientServicePorts, workerProfileServices } from './service-worker.js'
import { createTaskHandoffEngine, type Handoff } from './task-handoffs.js'

export function openTaskHandoffs(
  state: AssemblyBase & StoresState & WorkersState,
  host: Host,
  services: ClientServicePorts,
  commandQueue: CommandQueue,
) {
  const {
    o,
    jobTables,
    clock,
    activationBarrier,
    sessionOwnership,
    workspaceCatalog,
    supervisorRegistry,
    registry,
    pool,
    preferences,
  } = state
  if (!jobTables || !o.packageRuntime) return undefined
  const store = new TaskHandoffs<ClientModuleHandoffRequest>(jobTables.table('task_handoffs'))
  const profileServices = workerProfileServices(pool)
  const sessionContext: LocalContext = {
    host,
    registry: supervisorRegistry,
    prompter: state.prompter,
    clock,
    agnesVersion: '0.0.0',
    quiescenceWaitMs: 2_000,
    auth: { config: { transport: 'unix' }, nonces: state.nonces, clock },
    commandQueue,
    activationBarrier,
    workspaces: workspaceCatalog,
    sessionOwnership,
    resolveNewSessionActor: newSessionActorResolver(o.profile),
    sessionCredentialAuthority: true,
    hasSessionFact: (id) => registry.get(id) !== undefined || workspaceCatalog.sessionPath(id) !== undefined,
  }
  const credential = (extension: string, service: string) => ({
    kind: 'surface-service',
    source: 'client-web',
    subjectCredential: { kind: 'local' },
    grants: [{ extension, name: service, range: '*' }],
  })
  const available = (task: Handoff) =>
    sessionOwnership.resolve(task.sessionId)?.principalId === task.request.actor &&
    sessionOwnership.creator(task.sessionId) === 'handoff' &&
    !preferences.get(task.sessionId).archived
  const restore = async (task: Handoff) => {
    if (!available(task)) throw rpcError('CAPABILITY_DENIED')
    const binding = await workspaceCatalog.restoreBinding(task.sessionId)
    if (binding.workspaceId !== task.workspaceId || binding.canonicalRoot !== task.cwd)
      throw rpcError('CAPABILITY_DENIED')
    return registry.open({ key: task.sessionId, cwd: binding.canonicalRoot, binding, resume: true })
  }
  return {
    create(jobs: JobsRepo | undefined) {
      if (!jobs) return undefined
      return createTaskHandoffEngine({
        store,
        jobs,
        queue: commandQueue,
        available,
        async resolveTarget(request) {
          if (!host.resolveAgent) throw rpcError('CAPABILITY_DENIED')
          const plan = await host.resolveAgent(request.action.agent)
          const workspace = await workspaceCatalog.ensure(request.action.workspace)
          if (!workspace.workspaceId) throw rpcError('CAPABILITY_DENIED')
          return { agentDigest: plan.digest, cwd: workspace.path, workspaceId: workspace.workspaceId }
        },
        async prepare(request, taskRef, admission, signal) {
          const { extension, service } = admission.prepare.proof
          return activationBarrier.admit('service').run(async () => {
            const result = await profileServices.callAdditive(
              { extension, service, input: { taskRef, locale: request.locale ?? 'en' } },
              credential(extension, service),
              signal,
              admission.prepare,
            )
            return 'output' in result ? result.output : undefined
          })
        },
        async open(task, signal) {
          if (available(task)) await restore(task)
          else {
            if (preferences.get(task.sessionId).archived) throw rpcError('CAPABILITY_DENIED')
            const endpoint = new LocalEndpoint({
              clock,
              principalId: task.request.actor,
              profile: o.profile.name,
            })
            endpoint.conn.authKind = 'local'
            endpoint.conn.credentialKind = 'local'
            endpoint.conn.credential = { kind: 'local' }
            try {
              await createSessionInternal(
                sessionContext,
                {
                  cwd: task.cwd,
                  mcpServers: [],
                  _meta: {
                    'ai.agnes.harness': {
                      sessionKey: task.sessionId,
                      agent: task.request.action.agent,
                      agentDigest: task.agentDigest,
                    },
                  },
                },
                { conn: endpoint.conn, clock, signal },
                {
                  handoff: true,
                  validateWorkspace: async (cwd, sessionId) => {
                    const directory = await workspaceCatalog.validate(cwd)
                    if (sessionId !== task.sessionId || directory.path !== task.cwd)
                      throw rpcError('CAPABILITY_DENIED')
                    return directory
                  },
                  afterBind: async (sessionId) => {
                    const binding = await workspaceCatalog.restoreBinding(sessionId)
                    if (binding.workspaceId !== task.workspaceId) throw rpcError('CAPABILITY_DENIED')
                  },
                },
              )
            } finally {
              await endpoint.close()
            }
          }
          if (!available(task)) throw rpcError('CAPABILITY_DENIED')
          preferences.initializeTitle(task.sessionId, task.title)
        },
        async inspectInput(task) {
          return (await restore(task)).session.inspectHandoffInput()
        },
        async start(task, admission, signal) {
          if (!available(task)) throw rpcError('CAPABILITY_DENIED', { _servicePhase: 'pre-dispatch' })
          const { extension, service } = admission.start.proof
          const params = {
            sessionId: task.sessionId,
            commandId: task.sessionId,
            extension,
            service,
            input: task.input,
          }
          const actor = credential(extension, service)
          return activationBarrier.admit('service').run(async () => {
            if ((await services.inspectService(params, actor)).kind !== 'effect')
              throw rpcError('CAPABILITY_DENIED', { _servicePhase: 'pre-dispatch' })
            return services.callAdditiveService(
              params,
              actor,
              signal,
              {
                commandId: params.commandId,
                handoff: { sessionId: task.sessionId, taskRef: task.taskRef },
              },
              admission.start,
            )
          })
        },
      })
    },
  }
}
