import type { ToolResult } from '@agnes/extension-api'
import { describe, expect, it } from 'vitest'
import {
  noteRepeatedCall,
  repeatedCallNotices,
  repeatedCallNoticesSent,
} from '../src/execution/turn/repeat-reminder.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const result = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
/** The notice one settled call earns, taken off the queue the way a sent request takes it. */
const earned = (owner: object, name: string, args: unknown, r: ToolResult) => {
  noteRepeatedCall(owner, name, args, r)
  const [text] = repeatedCallNotices(owner)
  repeatedCallNoticesSent(owner)
  return text
}
const notes = (owner: object, calls: Array<[string, unknown, string]>) =>
  calls.map(([name, args, text]) => earned(owner, name, args, result(text)))

describe('repeat reminder', () => {
  it('notes the 3rd, 5th and 8th identical call in a row: gently first, then in detail', () => {
    const owner = {}
    const seen = notes(
      owner,
      Array.from({ length: 9 }, () => ['read', { path: 'a.txt' }, 'same']),
    )
    expect(
      seen.map((n) => (n === undefined ? '-' : n.includes('Repeated tool call detected') ? 'D' : 'G')),
    ).toEqual(['-', '-', 'G', '-', 'D', '-', '-', 'D', '-'])
    expect(seen[4]).toContain('read called 5 times in a row')
    expect(seen[4]).toContain('{"path":"a.txt"}')
  })

  it('does not count a call whose result changed: polling is not a loop', () => {
    const owner = {}
    const seen = notes(
      owner,
      Array.from(
        { length: 6 },
        (_, i) => ['job_output', { id: 'j1' }, `progress ${i}`] as [string, unknown, string],
      ),
    )
    expect(seen.every((n) => n === undefined)).toBe(true)
  })

  it('treats results that differ only in elapsed time as the same', () => {
    const owner = {}
    const seen = notes(owner, [
      ['bash', { cmd: 'npm test' }, '1 failed\nDone in 2.31s'],
      ['bash', { cmd: 'npm test' }, '1 failed\nDone in 2.34s'],
      ['bash', { cmd: 'npm test' }, '1 failed\nDone in 350ms'],
    ])
    expect(seen[2]).toBeDefined()
  })

  it('treats results that differ only in a timestamp or clock time as the same', () => {
    const owner = {}
    const seen = notes(owner, [
      ['bash', { cmd: 'run' }, 'error at 2026-11-06T10:21:03.120Z'],
      ['bash', { cmd: 'run' }, 'error at 2026-11-06 10:21:09+08:00'],
      ['bash', { cmd: 'run' }, 'error at 11:02:45'],
    ])
    expect(seen[2]).toBeDefined()
    const same = notes({}, [
      ['bash', { cmd: 'run' }, 'error at 2026-11-06T10:21:03Z'],
      ['bash', { cmd: 'run' }, 'error at 2027-01-01T00:00:00Z'],
      ['bash', { cmd: 'run' }, 'error at 2028-05-05T05:05:05Z'],
    ])
    expect(same[2]).toBeDefined()
  })

  it('still tells results apart when a count or a longer wait changes', () => {
    const owner = {}
    const counts = notes(owner, [
      ['bash', { cmd: 'npm test' }, '3 failed in 1.2s'],
      ['bash', { cmd: 'npm test' }, '2 failed in 1.3s'],
      ['bash', { cmd: 'npm test' }, '1 failed in 1.1s'],
    ])
    expect(counts[2]).toBeUndefined()
    const minutes = notes({}, [
      ['job_output', { id: 'j1' }, 'running, 10 minutes left'],
      ['job_output', { id: 'j1' }, 'running, 5 minutes left'],
      ['job_output', { id: 'j1' }, 'running, 1 minutes left'],
    ])
    expect(minutes[2]).toBeUndefined()
    // How long a polled job has run, written with its minutes (job_output does), stays progress
    // even under a minute: only a bare short duration is timing noise.
    const running = notes({}, [
      ['job_output', { jobId: 'j1' }, 'make: building\n[running for 0m05s; exit pending]'],
      ['job_output', { jobId: 'j1' }, 'make: building\n[running for 0m12s; exit pending]'],
      ['job_output', { jobId: 'j1' }, 'make: building\n[running for 1h02m03s; exit pending]'],
    ])
    expect(running[2]).toBeUndefined()
  })

  it('does not count a countdown in seconds as a repeat', () => {
    const seen = notes({}, [
      ['job_output', { id: 'j1' }, 'running, 30s left'],
      ['job_output', { id: 'j1' }, 'running, 20s left'],
      ['job_output', { id: 'j1' }, 'running, 10s left'],
    ])
    expect(seen[2]).toBeUndefined()
    const words = notes({}, [
      ['job_output', { id: 'j1' }, '30 seconds remaining'],
      ['job_output', { id: 'j1' }, '20 seconds remaining'],
      ['job_output', { id: 'j1' }, '10 seconds remaining'],
    ])
    expect(words[2]).toBeUndefined()
  })

  it('does not read a number at the end of a line and a word on the next line as a duration', () => {
    const seen = notes({}, [
      ['bash', { cmd: 'retry' }, 'Retry count: 3\nsec ago'],
      ['bash', { cmd: 'retry' }, 'Retry count: 4\nsec ago'],
      ['bash', { cmd: 'retry' }, 'Retry count: 5\nsec ago'],
    ])
    expect(seen[2]).toBeUndefined()
  })

  it('compares blocks that are not text as they are', () => {
    const image = (size: number): ToolResult => ({
      content: [
        { type: 'image', ref: { sha256: '0'.repeat(64), size, mime: 'image/png' }, mime: 'image/png' },
      ],
    })
    const run = (sizes: number[]) => {
      const owner = {}
      return sizes.map((n) => earned(owner, 'shot', {}, image(n))).at(-1)
    }
    expect(run([1, 1, 1])).toBeDefined()
    expect(run([1, 2, 3])).toBeUndefined()
  })

  it('starts again after a different call in between', () => {
    const owner = {}
    const same: [string, unknown, string] = ['read', { path: 'a.txt' }, 'same']
    const seen = notes(owner, [same, same, ['grep', { q: 'x' }, 'hit'], same, same, same])
    expect(seen.slice(0, 5).every((n) => n === undefined)).toBe(true)
    expect(seen[5]).toBeDefined()
  })

  it('treats argument key order as the same call', () => {
    const owner = {}
    const seen = notes(owner, [
      ['edit', { a: 1, b: 2 }, 'ok'],
      ['edit', { b: 2, a: 1 }, 'ok'],
      ['edit', { a: 1, b: 2 }, 'ok'],
    ])
    expect(seen[2]).toBeDefined()
  })

  it('counts each session on its own', () => {
    const a = {}
    const b = {}
    const call: [string, unknown, string] = ['read', {}, 'same']
    notes(a, [call, call])
    expect(notes(b, [call])[0]).toBeUndefined()
    expect(notes(a, [call])[0]).toBeDefined()
  })

  it('quotes at most 500 characters of the arguments', () => {
    const owner = {}
    const big = { body: 'x'.repeat(5000) }
    const seen = notes(
      owner,
      Array.from({ length: 5 }, () => ['write', big, 'ok']),
    )
    const quoted = seen[4]?.match(/x+/)?.[0] ?? ''
    expect(quoted.length).toBeLessThanOrEqual(500)
    expect(seen[4]?.length ?? 0).toBeLessThan(900)
  })

  it('says nothing when the arguments cannot be compared', () => {
    const owner = {}
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    for (let i = 0; i < 3; i++) expect(earned(owner, 'read', cyclic, result('same'))).toBeUndefined()
  })

  it('keeps the notices of one batch until a request carries them', () => {
    const owner = {}
    for (let i = 0; i < 5; i++) noteRepeatedCall(owner, 'read', {}, result('same'))
    expect(repeatedCallNotices(owner)).toHaveLength(2)
    repeatedCallNoticesSent(owner)
    expect(repeatedCallNotices(owner)).toEqual([])
  })

  it('reaches the ledger as a notice after the third identical result, which is recorded as returned', async () => {
    const registry = new ToolRegistry()
    registry.add(
      readTool(async () => result('same')),
      { source: 'agnes/tools-core', trust: 'builtin' },
    )
    const provider = fakeProvider([
      toolTurn('read', {}),
      toolTurn('read', {}),
      toolTurn('read', {}),
      textTurn('done'),
    ])
    const { session, log } = await openSession({ provider, registry })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    const text = (data: unknown) =>
      ((data as { content: Array<{ type: string; text?: string }> }).content ?? [])
        .map((b) => b.text ?? '')
        .join('')
    const results = await log.scan({ type: 'tool/result', limit: 10 })
    expect(results.map((r) => text(r.data))).toEqual(['same', 'same', 'same'])
    const notices = (await log.scan({ type: 'user/message', limit: 20 })).filter(
      (r) =>
        (r.data as { kind?: string }).kind === 'notice' && text(r.data).includes('repeating the exact same'),
    )
    expect(notices).toHaveLength(1)
    expect(notices[0]?.seq).toBeGreaterThan(results[2]?.seq ?? 0)
    const sent = provider.requests.at(-1)?.messages.at(-1)
    expect(JSON.stringify(sent)).toContain('<harness kind=\\"notice\\">')
  })
})
