import { probeUnattendedApproval } from '@agnes/core/testkit'
import * as sdk from '@agnes/sdk'
import { expect, it, vi } from 'vitest'
import { webhookSessions, webhookTriggerActor } from '../src/supervisor/webhook-sessions.js'

const trigger = { provider: 'github', ruleId: 'r1', deliveryId: 'd1' }

it.each(['standard', 'team-review'])('opens preset %s with deployment permissions', async (agent) => {
  const createSession = vi.fn(async () => ({ id: 'created' }))
  const client = vi.spyOn(sdk, 'createClient').mockReturnValue({
    initialize: async () => {},
    createSession,
    close: async () => {},
  } as unknown as sdk.NodeClient)
  const enqueue = vi.fn(async () => {})
  const sessions = webhookSessions('/synthetic', { pid: 1, processStartId: 'synthetic' }, enqueue)
  const input = {
    sessionKey: 'agnes:webhook:r1:synthetic',
    workspace: '/work/review',
    agent,
    bundles: ['team#review'],
    prompt: 'Review the issue',
    unattendedApproval: 'refuse' as const,
    trigger,
  }
  try {
    await sessions.create(input)
    expect(createSession).toHaveBeenCalledWith({
      cwd: input.workspace,
      preset: agent,
      permission: 'default',
      bundles: input.bundles,
      sessionKey: input.sessionKey,
    })
    expect(enqueue).toHaveBeenCalledWith(input)
  } finally {
    client.mockRestore()
    await sessions.close()
  }
})

it.each([
  ['refuse', { unattendedApproval: 'refuse', interaction: 'unattended' }],
  ['notify', { unattendedApproval: 'notify' }],
  [undefined, { unattendedApproval: 'notify' }],
] as const)('marks a webhook delivery under %s as the rule declares attendance', async (policy, attrs) => {
  // Nobody answers a `refuse` rule, so its turn offers no tool that waits on a person; under `notify`
  // the owner answers later and the turn stays attended.
  const actor = webhookTriggerActor({ trigger, ...(policy ? { unattendedApproval: policy } : {}) })
  expect(actor).toEqual({
    id: 'webhook:r1',
    org: 'webhook',
    role: 'trigger',
    deptPath: [],
    attrs: { ...trigger, ...attrs },
  })
  const result = await probeUnattendedApproval({
    actor,
    origin: 'system',
    content: [{ type: 'text', text: 'go' }],
  })
  expect(result).toMatchObject(
    policy === 'refuse'
      ? { reason: 'completed', refused: true, tool: { code: 'UNATTENDED_APPROVAL_REFUSED', isError: true } }
      : { reason: 'parked', refused: false },
  )
})
