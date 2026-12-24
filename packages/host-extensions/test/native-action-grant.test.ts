import type { ToolContext } from '@agnes/extension-api'
import { expect, it } from 'vitest'
import { fixtureTool } from '../../host/test/fixtures/tool.js'
import type { RegMeta } from '../src/ext-host/ports.js'
import { rowApiFixture } from './fixtures/row-api.js'

it('binds the private invocation to a live reviewed registration and expires it at return', async () => {
  const tool = fixtureTool('computer_use')
  expect(() => rowApiFixture().api.tools.register(tool)).toThrow()
  expect(() => rowApiFixture({ nativeAction: true }).api.tools.register(tool)).toThrow()
  let review = {} as never
  const grant: { nativeAction?: true } = { nativeAction: true }
  const f = rowApiFixture(grant, { nativeReview: () => review })
  let registration: RegMeta | undefined
  const add = f.ports.tools.add
  f.ports.tools.add = (tool, meta) => {
    registration = meta
    return add(tool, meta)
  }
  let retained: ToolContext['nativeActionInvocation']
  const signal = new AbortController().signal
  const request = { method: 'listApps', params: {} }
  let onEntry = () => {}
  f.api.tools.register({
    ...tool,
    async execute(_args, ctx) {
      retained = ctx.nativeActionInvocation
      expect({ ...ctx }).not.toHaveProperty('nativeActionInvocation')
      onEntry()
      expect(await retained?.invoke('tool', request, signal)).toEqual([])
      return { content: [] }
    },
  })
  const registered = f.tools[0]
  if (!registered) throw new Error('missing registration')
  expect(registration?.actionReviewCurrent?.()).toBe(true)
  const context = Object.defineProperty({ ...f.context }, 'nativeActionInvocation', {
    value: { invoke: async () => [] },
  }) as unknown as ToolContext
  await registered.execute(request, context)
  expect(() => retained?.invoke('tool', request, signal)).toThrow()
  onEntry = () => {
    delete grant.nativeAction
  }
  await expect(registered.execute(request, context)).rejects.toThrow('expired')
  expect(registration?.actionReviewCurrent?.()).toBe(false)
  onEntry = () => {
    throw new Error('revoked registration entered the tool')
  }
  await expect(registered.execute(request, context)).rejects.toThrow('expired')
  grant.nativeAction = true
  onEntry = () => {
    review = {} as never
  }
  await expect(registered.execute(request, context)).rejects.toThrow('expired')
  expect(registration?.actionReviewCurrent?.()).toBe(false)
})
