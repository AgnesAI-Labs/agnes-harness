import type { SkillRuntimeInput } from '@agnes/resource-control-runtime'
import { expect, it } from 'vitest'
import type { AssemblyContext } from '../../src/runtime/assemble/context.js'
import type { ProcessServices } from '../../src/runtime/assemble/process-services.js'
import { createSkillState } from '../../src/runtime/assemble/skills.js'

const emptySkills: SkillRuntimeInput = {
  list: () => [],
  read: () => ({ ok: false, code: 'NOT_FOUND' }),
  readFile: () => ({ ok: false, code: 'NOT_FOUND' }),
}

it('preserves invocation flags through live and discovery views across publication and rollback', () => {
  const flags = { disabled: false, modelInvocable: false, userInvocable: true }
  const source = { ...emptySkills, invocation: () => flags }
  const state = createSkillState(
    {
      deps: { skillResources: source, profileDir: '/profile', homeDir: '/home' },
      dataDir: '/data',
      profile: {},
      gates: {},
    } as unknown as AssemblyContext,
    { skillReadRoots: {} } as ProcessServices,
  )
  expect(state.liveInput.invocation?.('skill')).toEqual(flags)
  expect(state.discovery.invocation?.('skill')).toEqual(flags)
  const disabled = {
    ...emptySkills,
    invocation: () => ({ disabled: true, modelInvocable: false, userInvocable: false }),
  }
  state.active = disabled
  expect(state.liveInput.invocation?.('skill')?.disabled).toBe(true)
  expect(state.discovery.invocation?.('skill')).toEqual(flags)
  state.preload = disabled
  expect(state.discovery.invocation?.('skill')?.disabled).toBe(true)
  state.active = state.preload = source
  expect(state.liveInput.invocation?.('skill')).toEqual(flags)
  expect(state.discovery.invocation?.('skill')).toEqual(flags)
  state.active = state.preload = emptySkills
  expect(state.liveInput.invocation?.('skill')).toBeUndefined()
  expect(state.discovery.invocation?.('skill')).toBeUndefined()
})
