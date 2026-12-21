import type { CurrentRuntimeLookup, HookPort, KernelOptions, SessionImpl, ToolRegistry } from '@agnes/core'
import { isMcpServerRowId } from '@agnes/extension-api/mcp-naming'
import { compositionTools } from '../profile/composition-visibility.js'
import type { AssemblyContext } from './context.js'
import type { RuntimeTargetHost } from './runtime-target.js'
import type { SkillState } from './skills.js'

type SessionRuntimePorts = Required<Pick<KernelOptions, 'currentRuntime' | 'hooksFactory'>>

/** Pair the runtime lookup with the hook ports it needs when a session has no published overlay. */
export function createSessionRuntimePorts(
  ctx: AssemblyContext,
  publisher: RuntimeTargetHost['publisher'],
  scopeSkills: SkillState['scopeTools'],
  hooksFactory: SessionRuntimePorts['hooksFactory'],
): SessionRuntimePorts {
  const runtime = sessionRuntimeLookup(ctx, publisher)
  if (!ctx.profile.composition && !scopeSkills) return { currentRuntime: runtime, hooksFactory }

  const fallbackHooks = new WeakMap<SessionImpl, HookPort>()
  return {
    currentRuntime: scopeFallbackSessionTools(runtime, ctx, scopeSkills, fallbackHooks),
    hooksFactory(session, engine) {
      const hooks = hooksFactory(session, engine)
      fallbackHooks.set(session, hooks)
      return hooks
    },
  }
}

/** An enabled trusted MCP row is mounted on this assembly. Connection state is not the fact. */
function mountedTrustedMcpCatalog(rows: AssemblyContext['live']['extensionRows']): boolean {
  return (
    rows
      .peek()
      ?.current()
      .some((row) => isMcpServerRowId(row.id) && !row.disabled) === true
  )
}

/**
 * The published generation, plus whether this assembly's mounted rows can publish a catalog.
 * The fact is read live here and frozen by the turn snapshot. A missing session view still answers,
 * so a fallback registry freezes the same fact without replacing its tools.
 */
function sessionRuntimeLookup(
  ctx: AssemblyContext,
  publisher: RuntimeTargetHost['publisher'],
): CurrentRuntimeLookup {
  const rows = ctx.live.extensionRows
  const override = ctx.deps.currentRuntime
  const delegate = override ?? {
    current: (sessionKey: string) => publisher.current().value.sessionScopes.get(sessionKey)?.runtime,
  }
  return {
    mcpCatalogCanPublish: () => mountedTrustedMcpCatalog(rows),
    current(sessionKey) {
      const current = delegate.current(sessionKey)
      if (!current) return undefined
      const runtime = override ? { ...current, tools: ctx.media.view(current.tools) } : current
      if (!mountedTrustedMcpCatalog(rows)) return runtime
      return { ...runtime, mcpCatalogCanPublish: true }
    },
  }
}

/** Scope composition visibility and synthesized native readers for direct Core children without a runtime overlay. */
function scopeFallbackSessionTools(
  runtime: CurrentRuntimeLookup,
  ctx: AssemblyContext,
  scopeSkills: SkillState['scopeTools'],
  fallbackHooks: WeakMap<SessionImpl, HookPort>,
): CurrentRuntimeLookup {
  const composed = new WeakMap<SessionImpl, ToolRegistry>()
  return {
    ...runtime,
    current(key) {
      const current = runtime.current(key)
      if (current) {
        if (!scopeSkills) return current
        const tools = scopeSkills(key, current.tools)
        return tools === current.tools ? current : { ...current, tools }
      }
      const session = ctx.live.kernel.peek()?.get(key)
      if (!session?.d.resources) return undefined
      let tools: ToolRegistry = session.d.registry
      if (ctx.profile.composition) {
        let view = composed.get(session)
        if (!view) {
          view = compositionTools(
            session.d.registry,
            ctx.profile.composition,
            ctx.profile.compositionToolScope,
          )
          composed.set(session, view)
        }
        tools = view
      }
      if (scopeSkills) tools = scopeSkills(key, tools)
      if (tools === session.d.registry) return undefined
      const hooks = fallbackHooks.get(session)
      return hooks
        ? {
            tools,
            hooks,
            resources: session.d.resources,
            ...(session.d.runtimePromptPreloader
              ? { runtimePromptPreloader: session.d.runtimePromptPreloader }
              : {}),
          }
        : undefined
    },
  }
}
