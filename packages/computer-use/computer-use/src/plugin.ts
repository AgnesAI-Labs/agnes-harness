import {
  actionDescription,
  actionSchema,
  operationKind,
  validateActionResult,
  validateOperation,
} from '@agnes/cua/tool'
import { policyVersion } from '@agnes/cua-contract'
import type { PluginContextFacets, ProfileManagedInit, ToolDef } from '@agnes/extension-api'

export function createToolDefinition(
  view: 'text' | 'vision',
  _dialect: 'draft-07' | '2020-12' = '2020-12',
): ToolDef {
  return {
    name: 'computer_use',
    description: actionDescription(view),
    parameters: actionSchema(view),
    modelParameters: actionSchema(view),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      requiresApproval: 'destructive',
    },
    policyVersion: `${policyVersion}.method-v2`,
    classify(input) {
      const isReadOnly = operationKind(validateOperation(input, view).method) === 'read'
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
      const op = validateOperation(input, view)
      const reply = await ref.invoke(
        ctx.session.toolUseId,
        input as Parameters<typeof ref.invoke>[1],
        ctx.signal,
      )
      const value = validateActionResult(op, reply)
      // The approved frame travels through the ephemeral image sink. Never persist pixels in tool text.
      const text =
        op.method === 'screenshot' && 'pixelWidth' in value
          ? `Window captured (${value.pixelWidth} × ${value.pixelHeight}). If the image is missing, observe again.`
          : JSON.stringify(value)
      return { content: [{ type: 'text', text }], isError: false }
    },
  }
}
// Authorization remains invocation-scoped. This resource only binds the current
// profile generation to its reviewed backend and owns its shutdown.
async function openProfile(init: ProfileManagedInit, execute: ToolDef['execute']) {
  const lifecycle = init.nativeActionLifecycle
  if (!lifecycle) throw new Error('NATIVE_LIFECYCLE_REQUIRED')
  let closing: ReturnType<typeof lifecycle.close> | undefined
  const close = (reason: Parameters<typeof lifecycle.close>[0]) => (closing ??= lifecycle.close(reason))
  init.onShutdown(close)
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
      execute(input: Parameters<ToolDef['execute']>[0], ctx: Parameters<ToolDef['execute']>[1]) {
        assertCurrent()
        ctx.signal.throwIfAborted()
        return execute(input, ctx)
      },
    }
  } catch (error) {
    await close('exit')
    throw error
  }
}

export const main = {
  apply(ctx: PluginContextFacets) {
    // The host projects the text-only schema per request through the reviewed
    // registration. Build flags must not pin a profile to the first model.
    const tool = createToolDefinition('vision')
    const handle = ctx.profileRuntime.register({
      id: 'aghdesktop',
      configSchema: { type: 'object', properties: {}, additionalProperties: false },
      defaultConfig: {},
      start: (init) => openProfile(init, tool.execute),
      async check(resource) {
        return resource.status()
      },
    })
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
