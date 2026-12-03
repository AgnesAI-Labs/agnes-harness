import { expect, it } from 'vitest'
import { mcpManageRefusal, refusedForParameters } from '../../src/resources/management-refusal.js'

it('reads only the daemon parameter refusal as proof that nothing happened', () => {
  const judge = refusedForParameters('plugin management')
  expect(judge({ code: 'INVALID_PARAMS', message: 'anything' })).toMatchObject({
    code: 'INVALID_PARAMS',
    message: expect.stringContaining('plugin management refused the request before changing anything'),
  })
  for (const other of [
    { code: 'HELPER_MANAGEMENT_FAILED' },
    { code: 'MCP_REQUEST_NOT_FOUND' },
    new Error('INVALID_PARAMS'),
    'INVALID_PARAMS',
    null,
    undefined,
  ])
    expect(judge(other)).toBeUndefined()
})

it.each([
  ['INVALID_PARAMS', 'its parameters are invalid'],
  ['MCP_DEFINITION_CONFLICT', 'Inspect it with list or status, or prepare it under a different serverId'],
  [
    'MCP_EXECUTABLE_NOT_FOUND',
    'Check that the executable exists and is executable at that path, or install it first',
  ],
  ['MCP_DEPLOYMENT_POLICY_DENIED', 'deployment policy'],
  ['MCP_CREDENTIALS_USE_AGH_SETTINGS', 'AGH Settings → MCP'],
  ['MCP_PROPOSAL_LIMIT', 'Commit or cancel'],
  ['MCP_REQUEST_LIMIT', 'Wait for them to finish'],
  ['MCP_REQUEST_NOT_FOUND', 'prepare again'],
  ['MCP_REQUEST_BUSY', 'status'],
  ['MCP_PROPOSAL_EXPIRED', 'Prepare it again'],
])('reads the mcp_manage daemon refusal %s as nothing happened, with its next step', (code, hint) => {
  const diagnostic = mcpManageRefusal({ code, message: 'The AGH extension operation did not finish.' })
  expect(diagnostic?.code).toBe(code)
  expect(diagnostic?.message).toContain('mcp_manage refused the request before changing anything')
  expect(diagnostic?.message).toContain(hint)
})

it('keeps mcp_manage failures the daemon can raise after a write uncertain', () => {
  for (const other of [
    // Raised again by every authority check, including those between writes.
    { code: 'MCP_LOCAL_OWNER_REQUIRED' },
    { code: 'HELPER_MANAGEMENT_FAILED' },
    { code: 'MCP_CONNECT_FAILED' },
    { code: 'toString' },
    new Error('MCP_DEFINITION_CONFLICT'),
    'MCP_DEFINITION_CONFLICT',
    null,
    undefined,
  ])
    expect(mcpManageRefusal(other)).toBeUndefined()
})
