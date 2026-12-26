import type { McpStatus } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { createMcpStatusFrameBuffer } from '../src/status-frame-buffer.js'

const status = (
  serverId: string,
  connectionState: McpStatus['connectionState'] = 'connecting',
): McpStatus => ({
  serverId,
  connectionState,
  observedRevision: null,
  catalogRevision: null,
  toolCount: 0,
  observedAt: new Date(0).toISOString(),
})

describe('createMcpStatusFrameBuffer', () => {
  it('queues every report before open() instead of sending it', () => {
    const sent: unknown[] = []
    const buffer = createMcpStatusFrameBuffer((frame) => sent.push(frame))
    buffer.report('a', status('a'))
    buffer.report('b', status('b', 'ready'))
    expect(sent).toEqual([])
  })

  it('open() sends every queued report in the order it was reported, then stops buffering', () => {
    const sent: unknown[] = []
    const buffer = createMcpStatusFrameBuffer((frame) => sent.push(frame))
    buffer.report('a', status('a'))
    buffer.report('b', status('b', 'ready'))
    buffer.open()
    expect(sent).toEqual([
      { kind: 'resourceStatus', serverId: 'a', status: status('a') },
      { kind: 'resourceStatus', serverId: 'b', status: status('b', 'ready') },
    ])

    buffer.report('c', status('c', 'unavailable'))
    expect(sent).toEqual([
      { kind: 'resourceStatus', serverId: 'a', status: status('a') },
      { kind: 'resourceStatus', serverId: 'b', status: status('b', 'ready') },
      { kind: 'resourceStatus', serverId: 'c', status: status('c', 'unavailable') },
    ])
  })

  it('a report after open() is never buffered, regardless of what happened before', () => {
    const sent: unknown[] = []
    const buffer = createMcpStatusFrameBuffer((frame) => sent.push(frame))
    buffer.open()
    buffer.report('a', status('a', 'ready'))
    expect(sent).toEqual([{ kind: 'resourceStatus', serverId: 'a', status: status('a', 'ready') }])
  })

  it('open() is idempotent: a second call never re-sends anything', () => {
    const sent: unknown[] = []
    const buffer = createMcpStatusFrameBuffer((frame) => sent.push(frame))
    buffer.report('a', status('a'))
    buffer.open()
    buffer.open()
    expect(sent).toHaveLength(1)
  })

  it('flushes the first reports with their assigned identity and drops retired or unbound reports', () => {
    const sent: unknown[] = []
    const buffer = createMcpStatusFrameBuffer((frame) => sent.push(frame), true)
    const revision = 'a'.repeat(64)
    let incumbent = true
    const original = { id: '1'.repeat(32), revision, sequence: 1 }
    buffer.report('a', status('a'), { observation: original, isCurrent: () => incumbent })
    incumbent = false
    buffer.report('a', status('a', 'unavailable'))
    const first = { ...original, id: '2'.repeat(32), sequence: 2 }
    const ready = { ...first, sequence: 3 }
    buffer.report('a', status('a'), { observation: first, isCurrent: () => true })
    buffer.report('a', status('a', 'ready'), { observation: ready, isCurrent: () => true })
    buffer.open()
    buffer.report('a', status('a', 'unavailable'))
    expect(sent).toEqual([
      { kind: 'resourceStatus', serverId: 'a', status: status('a'), observation: first },
      { kind: 'resourceStatus', serverId: 'a', status: status('a', 'ready'), observation: ready },
    ])
  })
})
