import type { Context } from '@agnes/cordis'
import { Component, createElement, type ReactNode } from 'react'
import { effectiveApplication } from './application-identity.js'
import type { ClientContext, ClientModule } from './client-module.js'
import {
  type ContributionAvailability,
  ownContribution,
  revokeContributionOwner,
} from './contribution-scope.js'
import { scopedProfileStreams } from './profile-streams.js'
import { contributionScope } from './scoped-contributions.js'
import type {
  ClientProfileHandoffs,
  ClientProfileServices,
  ClientServiceApi,
  ModuleIdentity,
} from './service-contracts.js'
import type { LocaleCatalog, LocaleService } from './services-locale.js'
import type { SessionService } from './services-session.js'
import type { ThemeService } from './services-theme.js'
import {
  type HomeEntry,
  homeEntries,
  type UiExtensionContext,
  type WorkbenchPanel,
  workbenchPanels,
} from './ui-registries.js'

class AdditiveRenderGuard extends Component<{ children?: ReactNode; fail(): void }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override componentDidCatch() {
    this.props.fail()
  }
  override render() {
    return this.state.failed ? null : this.props.children
  }
}

/** A native module shares this document. This facade limits only host-supplied capabilities. */
export async function applyAdditiveModule(options: {
  mod: ClientModule
  ctx: Context
  config: ModuleIdentity
  availability: ContributionAvailability
  locale: LocaleService
  theme: ThemeService
  session: SessionService
  services: ClientServiceApi
  profileServices: ClientProfileServices
  handoffs?: ClientProfileHandoffs
  onConflict(): void
}): Promise<void> {
  const { mod, ctx, config, availability, locale, theme, session, services, profileServices, onConflict } =
    options
  const { binding, additiveUi: approval, homeEntries: declarations } = config
  if (!binding || !approval || !declarations?.length) throw new Error('Missing additive UI declaration')
  const owner = binding.owner
  const scope = contributionScope((off) => ctx.effect(() => off))
  ownContribution(owner, scope.stop, (off) => ctx.effect(() => off))
  const conflict = () => {
    revokeContributionOwner(owner)
    onConflict()
  }
  const renderFailed = () => {
    if (availability.getSnapshot()?.availability === 'active') conflict()
  }
  function readPresentation<T>(read: () => T): T | undefined {
    try {
      return read()
    } catch {
      queueMicrotask(renderFailed)
      return undefined
    }
  }
  const pending = new Set<() => void>()
  let applying = true
  function stage(register: () => () => void): () => void {
    scope.assert()
    if (availability.getSnapshot()?.availability !== 'active')
      throw new Error('Contribution scope is revoked')
    if (!applying) {
      try {
        return ownContribution(owner, register(), scope.effect)
      } catch (error) {
        conflict()
        throw error
      }
    }
    let off: (() => void) | undefined
    const commit = () => {
      off = ownContribution(owner, register(), scope.effect)
    }
    pending.add(commit)
    return () => {
      pending.delete(commit)
      off?.()
    }
  }
  const prefix = `additive:${owner}:`
  const catalogKeys = new Set<string>()
  const localKey = (key: string) => (catalogKeys.has(key) ? `${prefix}${key}` : key)
  const t: LocaleService['t'] = (key, vars) => locale.t(localKey(key), vars)
  const localeFacade = Object.freeze({
    get locale() {
      return locale.locale
    },
    getSnapshot: locale.getSnapshot,
    subscribe: locale.subscribe,
    t,
    register(namespace: string, catalog: LocaleCatalog) {
      const entries = Object.entries(catalog).map(([lang, dictionary]) => [
        lang,
        Object.fromEntries(
          Object.entries(dictionary).map(([key, value]) => {
            catalogKeys.add(key)
            return [`${prefix}${key}`, value]
          }),
        ),
      ])
      return stage(() => locale.register(`${prefix}${namespace}`, Object.fromEntries(entries)))
    },
  })
  function safeContext(context: UiExtensionContext): UiExtensionContext {
    const sessionId = session.getSnapshot()
    return {
      t,
      ...(sessionId ? { data: { session: { id: sessionId } } } : {}),
      ...(context.selection === undefined ? {} : { selection: context.selection }),
    }
  }
  const effect: ClientContext['effect'] = (callback, label) => {
    scope.assert()
    const off = ctx.effect(callback, label)
    scope.effect(() => {
      void Promise.resolve(off()).catch(() => undefined)
    })
    return off
  }
  const context = Object.freeze({
    effect,
    module: Object.freeze({
      packageId: config.packageId,
      clientId: config.clientId,
      revision: config.revision,
      publicConfig: config.publicConfig,
    }),
    availability,
    agnes: Object.freeze({ services }),
    profile: Object.freeze({
      services: profileServices,
      streams: scopedProfileStreams(config, availability, scope.effect),
      ...(options.handoffs === undefined ? {} : { handoffs: options.handoffs }),
    }),
    sessionStreams: scopedProfileStreams(config, availability, scope.effect, session),
    locale: localeFacade,
    theme: Object.freeze({ getSnapshot: theme.getSnapshot, subscribe: theme.subscribe }),
    session: Object.freeze({
      get sessionId() {
        return session.sessionId
      },
      getSnapshot: session.getSnapshot,
      subscribe: session.subscribe,
      readiness: Object.freeze({ ...session.readiness }),
    }),
    homeEntries: Object.freeze({
      register(entry: HomeEntry) {
        const index = declarations.findIndex(({ id }) => id === entry.id)
        if (declarations[index]?.placement !== (entry.placement ?? 'secondary'))
          throw new Error('Undeclared home entry placement')
        const { component: Page, subtitleKey, ...data } = entry
        return stage(() =>
          homeEntries.registerAdditive(
            config.packageId,
            {
              ...data,
              titleKey: localKey(entry.titleKey),
              ...(subtitleKey === undefined ? {} : { subtitleKey: localKey(subtitleKey) }),
              component: ({ context }) =>
                createElement(
                  AdditiveRenderGuard,
                  { fail: renderFailed },
                  createElement(Page, { context: safeContext(context) }),
                ),
            },
            { approvedAt: approval.approvedAt, owner, index },
            conflict,
          ),
        )
      },
    }),
    workbenchPanels: Object.freeze({
      register(entry: WorkbenchPanel) {
        if (entry.edge !== 'right') throw new Error('Additive UI only registers right panels')
        const { component: Panel, title, count, when, ...data } = entry
        return stage(() => {
          if (effectiveApplication()?.workbench?.tabs?.some(({ id }) => `application.${id}` === entry.id))
            throw new Error(`UI extension already registered: ${entry.id}`)
          return workbenchPanels.registerAdditive(
            {
              ...data,
              titleKey: localKey(entry.titleKey),
              visibility: 'contextual',
              when: (context) =>
                Boolean(
                  session.getSnapshot() && (!when || readPresentation(() => when(safeContext(context)))),
                ),
              ...(title
                ? {
                    title: (context: UiExtensionContext) =>
                      readPresentation(() => title(safeContext(context))) ?? t(entry.titleKey),
                  }
                : {}),
              ...(count
                ? {
                    count: {
                      subscribe: count.subscribe,
                      read: (context: UiExtensionContext) =>
                        readPresentation(() => count.read(safeContext(context))),
                    },
                  }
                : {}),
              component: ({ context, headerId }) =>
                createElement(
                  AdditiveRenderGuard,
                  { fail: renderFailed },
                  createElement(Panel, {
                    context: safeContext(context),
                    ...(headerId === undefined ? {} : { headerId }),
                  }),
                ),
            },
            conflict,
          )
        })
      },
    }),
  })
  try {
    // The public author interface includes legacy capabilities; those are deliberately absent here.
    const setup = ctx.effect(() => Reflect.apply(mod.apply, mod, [context, context.module]))
    scope.effect(() => {
      void Promise.resolve(setup()).catch(() => undefined)
    })
    await setup
    scope.assert()
    applying = false
    for (const register of pending) register()
  } catch (error) {
    scope.stop()
    throw error
  } finally {
    pending.clear()
  }
}
