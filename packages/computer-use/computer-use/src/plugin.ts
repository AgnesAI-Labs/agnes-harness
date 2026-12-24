import {
  type ActionOptions,
  actionDescription,
  actionSchema,
  operationKind,
  stateResultText,
  validateActionResult,
  validateOperation,
} from '@agnes/cua/tool'
import { policyVersion } from '@agnes/cua-contract'
import type { PluginContextFacets, ProfileManagedInit, ToolDef } from '@agnes/extension-api'
import { readOptions } from './read-options.js'

export function createToolDefinition(
  view: 'text' | 'vision',
  _dialect: 'draft-07' | '2020-12' = '2020-12',
  options?: ActionOptions,
): ToolDef {
  const scope = options && structuredClone(options)
  return {
    name: 'computer_use',
    description: actionDescription(view, scope),
    parameters: actionSchema(view, scope),
    modelParameters: actionSchema(view, scope),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      requiresApproval: 'destructive',
    },
    policyVersion: `${policyVersion}.method-v2.1`,
    classify(input) {
      const isReadOnly = operationKind(validateOperation(input, view, scope).method) === 'read'
      return {
        isReadOnly,
        isDestructive: !isReadOnly,
        replay: 'never',
        requiresApproval: isReadOnly ? 'never' : 'destructive',
        approvalScopes: [],
      }
    },
    async execute(input, ctx) {
      const ref = ctx.nativeActionInvocation
      if (!ref || ctx.signal.aborted) throw new Error('NATIVE_INVOCATION_REQUIRED')
      const op = validateOperation(input, view, scope)
      const page = op.method === 'getState' && scope?.platform === 'darwin'
      if (page && ctx.outputMaxBytes < 2) throw new Error('UNAVAILABLE')
      const reply = await ref.invoke(
        ctx.session.toolUseId,
        input as Parameters<typeof ref.invoke>[1],
        ctx.signal,
      )
      ctx.signal.throwIfAborted()
      const value = validateActionResult(op, reply, scope)
      // The approved frame travels through the ephemeral image sink. Never persist pixels in tool text.
      const text =
        op.method === 'screenshot' && 'pixelWidth' in value
          ? `Window captured (${value.pixelWidth} × ${value.pixelHeight}). If the image is missing, observe again.`
          : page
            ? stateResultText(value, ctx.outputMaxBytes)
            : JSON.stringify(value)
      return { content: [{ type: 'text', text }], isError: false }
    },
  }
}
// Authorization remains invocation-scoped. This resource only binds the current
// profile generation to its reviewed backend and owns its shutdown.
async function openProfile(init: ProfileManagedInit, execute: ToolDef['execute']) {
  type Shutdown = Parameters<ProfileManagedInit['onShutdown']>[0]
  let owned: ProfileManagedInit['nativeActionLifecycle']
  let closing: ReturnType<Shutdown> | undefined
  const close: Shutdown = (reason) => {
    if (!closing) {
      const resource = owned
      closing = resource ? resource.close(reason) : Promise.resolve({ state: 'settled' })
    }
    return closing
  }
  init.onShutdown(close)
  const lifecycle = init.nativeActionLifecycle
  if (!lifecycle) throw new Error('NATIVE_LIFECYCLE_REQUIRED')
  owned = lifecycle
  function assertCurrent() {
    init.signal.throwIfAborted()
    init.assertCurrent()
    if (closing) throw new Error('NATIVE_SERVICE_RETIRED')
  }
  try {
    assertCurrent()
    await lifecycle.open(init.signal)
    assertCurrent()
    init.ready()
    return {
      status() {
        assertCurrent()
        return lifecycle.snapshot()
      },
      async execute(input: Parameters<ToolDef['execute']>[0], ctx: Parameters<ToolDef['execute']>[1]) {
        assertCurrent()
        ctx.signal.throwIfAborted()
        const result = await execute(input, ctx)
        assertCurrent()
        return result
      },
    }
  } catch (error) {
    await close('exit')
    throw error
  }
}

function registerProfile(ctx: PluginContextFacets, execute: ToolDef['execute']) {
  return ctx.profileRuntime.register({
    id: 'aghdesktop',
    configSchema: { type: 'object', properties: {}, additionalProperties: false },
    defaultConfig: {},
    start: (init) => openProfile(init, execute),
    async check(resource) {
      return resource.status()
    },
  })
}

export const main = {
  apply(ctx: PluginContextFacets) {
    // The host owns managed registrations and retires them in reverse order.
    const platform = process.platform // guards-allow-platform: select the native plugin's read schema
    const tool = createToolDefinition('vision', '2020-12', readOptions(platform))
    const handle = registerProfile(ctx, tool.execute)
    return ctx.tools.register({
      ...tool,
      async execute(input, call) {
        call.signal.throwIfAborted()
        if (!call.nativeActionInvocation) throw new Error('NATIVE_INVOCATION_REQUIRED')
        return (await handle.get()).execute(input, call)
      },
    })
  },
}
