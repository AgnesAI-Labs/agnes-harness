/** @vitest-environment happy-dom */
import type { ResourceOperation } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { ResourcePageFeedback } from '../src/operation-feedback.js'

const operation = (kind: string, state: ResourceOperation['state']): ResourceOperation => ({
  operationId: `op-${kind}-${state}`,
  kind,
  state,
  profile: 'local-dev',
  target: 'mcp:career-map',
  revision: 'a'.repeat(64),
  createdAt: '2026-12-02T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
})

it('tells plugin views to read again when an MCP connection is added, enabled, disabled, trusted or removed', () => {
  let invalidated = 0
  const count = () => invalidated++
  window.addEventListener('agnes:plugins-invalidated', count)
  try {
    const feedback = new ResourcePageFeedback()
    const t = (key: string) => key
    for (const kind of ['create', 'update', 'enable', 'disable', 'remove', 'trust.set'])
      feedback.capture()(operation(`_agnes/v1/mcp.servers.${kind}`, 'succeeded'), t)
    expect(invalidated).toBe(6)
    feedback.capture()(operation('_agnes/v1/mcp.servers.enable', 'failed'), t)
    feedback.capture()(operation('_agnes/v1/mcp.servers.test', 'succeeded'), t)
    feedback.capture()(operation('_agnes/v1/skills.desired', 'succeeded'), t)
    expect(invalidated).toBe(6)
    // A page that has moved on no longer shows the notice, but the connection still changed.
    const stale = feedback.capture()
    feedback.clear()
    stale(operation('_agnes/v1/mcp.servers.disable', 'succeeded'), t)
    expect(invalidated).toBe(7)
  } finally {
    window.removeEventListener('agnes:plugins-invalidated', count)
  }
})
