import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { directShellView } from '../src/step/model-tools.js'

const meta = {
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
  replay: 'never' as const,
  costHint: {},
}
function snapshotWith(parameters: Record<string, unknown>) {
  const registry = new ToolRegistry()
  registry.add(
    {
      name: 'shell',
      description: 'the shell describes itself',
      parameters: Type.Object(parameters as never, { additionalProperties: false }),
      meta,
      execute: async () => ({ content: [] }),
    } as never,
    { source: 'agnes/tools-core', trust: 'builtin', packageIdentity: '@agnes/base' } as never,
  )
  return registry.snapshot(1)
}
const describe_ = (parameters: Record<string, unknown>) =>
  directShellView(snapshotWith(parameters), ['tools-direct']).byName.get('shell')?.description

describe('the direct tool set rewrite of the shell description', () => {
  it('rewrites the standard shell, whose parameters the text names', () => {
    expect(
      describe_({
        command: Type.String(),
        timeoutMs: Type.Optional(Type.Integer()),
        timeoutToBackground: Type.Optional(Type.Boolean()),
        persistent: Type.Optional(Type.Boolean()),
      }),
    ).toContain('timeoutToBackground:false')
  })

  it('leaves a shell with other parameters its own description', () => {
    expect(
      describe_({
        command: Type.String(),
        timeout: Type.Optional(Type.Integer()),
        background: Type.Optional(Type.Boolean()),
      }),
    ).toBe('the shell describes itself')
  })
})
