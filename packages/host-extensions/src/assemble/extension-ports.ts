import { CoreError, type ProjectionRegistry, type SessionImpl } from '@agnes/core'
import { checkToolResultDelivery } from '@agnes/core/delivery'
import type { SessionRef } from '@agnes/extension-api'
import type { PublicationDispatch } from '@agnes/host-common/publication-dispatch'
import type { ExtensionActivationBarrier } from '../ext-host/activation-barrier.js'
import { ExtensionInvocation, type SessionResolver } from '../ext-host/invocation.js'
import type { KernelPorts } from '../ext-host/ports.js'
import { ServiceRegistry } from '../ext-host/services.js'
import { bindSessionModelBackend, type SessionModelBackend } from '../ext-host/session-model-control.js'

type Context = { session: Parameters<SessionResolver>[0]; signal: AbortSignal }
/** Assemble callback identities from core, never from a selector supplied by an extension. */
export function bindExtensionInvocations(
  ports: Omit<KernelPorts, 'extEvents' | 'projections' | 'services' | 'sessionModel'> & {
    projections: ProjectionRegistry
    services?: ServiceRegistry
    sessionModel?: SessionModelBackend
  },
  resolve: SessionResolver,
  canonicalSession: (session: SessionImpl) => SessionRef = (session) => ({
    key: session.key,
    lane: session.lane,
    workspaceRoot: session.workspaceRoot,
  }),
  resolveHook: SessionResolver = resolve,
  readProjections: ProjectionRegistry = ports.projections,
  activationBarrier?: ExtensionActivationBarrier,
  publication?: PublicationDispatch,
  invocationSink?: { current?: ExtensionInvocation },
): KernelPorts {
  const invocation = new ExtensionInvocation(activationBarrier)
  if (invocationSink) invocationSink.current = invocation
  const services = ports.services ?? new ServiceRegistry()
  const sessionWork = ports.sessionWork
  const wrap =
    <P, C extends Context, R>(callback: (payload: P, context: C) => R, owner: string) =>
    (payload: P, context: C) => {
      if (!publication)
        return invocation.runFor(
          context.session,
          context.signal,
          resolve,
          () => callback(payload, context),
          owner,
        )
      return publication.ordinary(() => {
        const session = resolve(context.session)
        return () =>
          invocation.runFor(
            context.session,
            context.signal,
            () => session,
            () => callback(payload, context),
            owner,
          )
      })
    }
  const canonicalWrap =
    <P, C extends Context, R>(callback: (payload: P, context: C, session: SessionImpl) => R, owner: string) =>
    (payload: P, context: C) => {
      const invoke = (sessionResolver: SessionResolver) =>
        invocation.runFor(
          context.session,
          context.signal,
          sessionResolver,
          (session) => callback(payload, { ...context, session: canonicalSession(session) }, session),
          owner,
        )
      if (!publication) return invoke(resolveHook)
      return publication.ordinary(() => {
        const session = resolveHook(context.session)
        return () => invoke(() => session)
      })
    }
  return {
    ...(ports.sessionModel ? { sessionModel: bindSessionModelBackend(ports.sessionModel, invocation) } : {}),
    ...(sessionWork
      ? {
          sessionWork: {
            register: (
              registration: import('@agnes/extension-api').SessionWorkRegistration,
              meta: import('../ext-host/ports.js').SessionWorkMeta,
            ) =>
              sessionWork.register(
                {
                  ...registration,
                  run: (context) =>
                    Promise.resolve(
                      invocation.runFor(
                        context.session,
                        context.signal,
                        resolve,
                        (session) => registration.run({ ...context, session: canonicalSession(session) }),
                        meta.source,
                      ),
                    ),
                },
                meta,
              ),
          },
        }
      : {}),
    services,
    tools: {
      add: (def, meta) =>
        ports.tools.add({ ...def, execute: wrap(def.execute.bind(def), meta.source) }, meta),
    },
    hooks: {
      on: (event, handler, meta) =>
        ports.hooks.on(
          event,
          canonicalWrap((payload, context, session) => {
            const input =
              event === 'turn_stopping' && session
                ? {
                    async enqueueNextTurn(text: string, key: string, signal: AbortSignal) {
                      invocation.assertActive(meta.source)
                      signal.throwIfAborted()
                      context.signal.throwIfAborted()
                      if (!text.trim() || text.length > 32768 || !key || key.length > 256)
                        throw new Error('invalid continuation input')
                      try {
                        await session.enqueue('next-turn', {
                          ifEmpty: true,
                          content: [{ type: 'text', text }],
                          actor: {
                            id: meta.source,
                            org: 'local',
                            role: 'extension',
                            deptPath: [],
                            attrs: {},
                          },
                          commandId: `${meta.source}:${key}`,
                          kind: 'follow_up',
                          trust: 'untrusted',
                        })
                      } catch (error) {
                        if (
                          error instanceof CoreError &&
                          error.code === 'E_RELATION' &&
                          error.message === 'continuation input competed with pending input'
                        )
                          return false
                        throw error
                      }
                      // run serializes against the active runner. Never await it inside that runner's hook.
                      void session
                        .run({ until: 'idle', signal: AbortSignal.any([signal, session.ac.signal]) })
                        .catch((error) =>
                          session.d.logger.warn('continuation run failed', { message: String(error) }),
                        )
                      return true
                    },
                  }
                : undefined
            checkToolResultDelivery(payload)
            return handler(payload, { ...context, ...(input ? { input } : {}) })
          }, meta.source),
          meta,
        ),
    },
    slots: {
      register: (slot, fill, meta) =>
        ports.slots.register(
          slot,
          (context, signal) => {
            const invoke = (sessionResolver: SessionResolver) =>
              invocation.runFor(
                context.session,
                signal,
                sessionResolver,
                () => fill(context, signal),
                meta.source,
              )
            if (!publication) return invoke(resolve)
            return publication.ordinary(() => {
              const session = resolve(context.session)
              return () => invoke(() => session)
            })
          },
          meta,
        ),
    },
    projections: {
      register: ports.projections.register.bind(ports.projections),
      read: (key, meta, beforeFold, laneOnly) =>
        publication
          ? publication.ordinary(
              () => () => invocation.readProjection(readProjections, key, meta, beforeFold, laneOnly),
            )
          : invocation.readProjection(readProjections, key, meta, beforeFold, laneOnly),
    },
    resources: ports.resources,
    registrations: (owner) => [...ports.registrations(owner), ...services.registrations(owner)].sort(),
    extEvents: { append: invocation.append },
    ...(ports.serviceProviders ? { serviceProviders: ports.serviceProviders } : {}),
  }
}
