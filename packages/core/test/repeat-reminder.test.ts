import { presetDefaults } from '@agnes/core-common/step/preset'
import type { ToolDef, ToolResult } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import { withRepeatReminder } from '../src/execution/turn/repeat-reminder.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { fixture } from './helpers/context-pipeline.js'
import { fakeProvider, type Script, sent, textTurn, toolTurn, usage } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const result = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
const noteOf = (r: ToolResult) => {
  const last = r.content.at(-1)
  return last?.type === 'text' && last.text.includes('[Repeat') ? last.text : undefined
}
const notes = (owner: object, calls: Array<[string, unknown, string]>) =>
  calls.map(([name, args, text]) => noteOf(withRepeatReminder(owner, name, args, result(text))))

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
      return sizes.map((n) => withRepeatReminder(owner, 'shot', {}, image(n))).at(-1)?.content.length
    }
    expect(run([1, 1, 1])).toBe(2)
    expect(run([1, 2, 3])).toBe(1)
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

  it('leaves the result as it was when the arguments cannot be compared', () => {
    const owner = {}
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const r = result('same')
    expect(withRepeatReminder(owner, 'read', cyclic, r)).toBe(r)
  })

  it('reaches the ledger: the third identical result carries the note', async () => {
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
    const texts = (await log.scan({ type: 'tool/result', limit: 10 })).map((r) =>
      ((r.data as { content: Array<{ type: string; text?: string }> }).content ?? [])
        .map((b) => b.text ?? '')
        .join(''),
    )
    expect(texts).toHaveLength(3)
    expect(texts[0]).not.toContain('[Repeat')
    expect(texts[1]).not.toContain('[Repeat')
    expect(texts[2]).toContain('[Repeat')
  })
})

const LOOKUP_SOURCE = {
  source: 'agnes/mcp-search',
  trust: 'builtin',
  packageIdentity: '@agnes/base',
} as const
const TARGET = 'lookup_parcel'
const OTHER_TARGET = 'other_lookup'
const search = (query = TARGET) => toolTurn('tool_search', { query, limit: 5 })
const describeTool = (name = TARGET) => toolTurn('tool_describe', { name })
const alternating = () => [search(), describeTool(), search(), describeTool(), search()]
const streamed = (script: Script): Script =>
  script.flatMap<Script[number]>((event) =>
    event.type === 'toolcall_end' ? [{ type: 'toolcall_delta', delta: '{' }, event] : [event],
  )

function lookupRegistry(
  options: {
    deferred?: boolean
    loadOnDescribe?: boolean
    failDescribe?: boolean
    otherTarget?: boolean
    searchOutput?: () => string
  } = {},
) {
  const registry = new ToolRegistry()
  const base = readTool() as ToolDef
  const target = { ...base, name: TARGET, meta: { ...base.meta, deferLoading: options.deferred === true } }
  const addTarget = () => registry.add(target, { source: 'test', trust: 'builtin' })
  const removeTarget = addTarget()
  if (options.otherTarget) registry.add({ ...base, name: OTHER_TARGET }, { source: 'test', trust: 'builtin' })
  registry.add(
    {
      ...base,
      name: 'tool_search',
      parameters: Type.Object({ query: Type.String(), limit: Type.Integer() }),
      execute: async () => result(options.searchOutput?.() ?? 'tool search output'),
    },
    LOOKUP_SOURCE,
  )
  registry.add(
    {
      ...base,
      name: 'tool_describe',
      parameters: Type.Object({ name: Type.String() }),
      execute: async (args, ctx) => {
        if (options.loadOnDescribe) await ctx.tools.disclose?.((args as { name: string }).name)
        return { ...result('tool description output'), isError: options.failDescribe === true }
      },
    },
    LOOKUP_SOURCE,
  )
  return { registry, addTarget, removeTarget }
}

function parallel(...scripts: Script[]): Script {
  const calls = scripts.flatMap((script) => script.filter((event) => event.type === 'toolcall_end'))
  return [
    sent(),
    ...calls.map((event, ordinal) => ({ ...event, call: { ...event.call, ordinal } })),
    usage(),
    { type: 'done', reason: 'toolUse' },
  ]
}

const retry = (partial: 'none' | 'delta' | 'call'): Script => [
  sent(),
  ...(partial === 'delta' ? [{ type: 'toolcall_delta' as const, delta: '{' }] : []),
  ...(partial === 'call' ? search().filter((event) => event.type === 'toolcall_end') : []),
  { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'fixture retry', retryable: true },
]

async function lookupRun({ session, log }: Pick<Awaited<ReturnType<typeof openSession>>, 'session' | 'log'>) {
  await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  return log.scan({ type: 'tool/result', limit: 30 })
}

const retainedNotes = (rows: Awaited<ReturnType<typeof lookupRun>>) =>
  rows.flatMap((row, index) => {
    const note = noteOf(row.data as ToolResult)
    return note ? [{ index, note }] : []
  })
const offeredNote = expect.stringContaining('schema is already offered')

describe('repeated discovery in accepted reasoning steps', () => {
  it('advises once on the third of five alternating lookups for the same offered tool', async () => {
    const provider = fakeProvider([...alternating().map(streamed), textTurn('done')])
    const opened = await openSession({ provider, registry: lookupRegistry().registry })
    try {
      const rows = await lookupRun(opened)
      expect(
        provider.requests.slice(0, 5).map((wire) => wire.tools.some((tool) => tool.name === TARGET)),
      ).toEqual([true, true, true, true, true])
      expect(rows.map((row) => row.origin)).toEqual([
        'tool:tool_search',
        'tool:tool_describe',
        'tool:tool_search',
        'tool:tool_describe',
        'tool:tool_search',
      ])
      const notes = retainedNotes(rows)
      expect(notes).toEqual([{ index: 2, note: offeredNote }])
      expect(notes[0]?.note).not.toMatch(/lookup_parcel|tool_search|tool_describe|limit/u)
      expect(
        provider.requests[3]?.messages.findLast((message) => message.role === 'tool_result')?.content,
      ).toEqual(expect.arrayContaining([{ type: 'text', text: offeredNote }]))
      expect(provider.requests[3]?.system).toEqual(provider.requests[2]?.system)
      expect(provider.requests[3]?.tools).toEqual(provider.requests[2]?.tools)
    } finally {
      await opened.session.close()
    }
  })

  it.each([
    {
      label: 'three identical searches before describing',
      scripts: [search(), search(), search(), describeTool(), search()],
      reminders: '00G00',
    },
    {
      label: 'three identical descriptions before searching',
      scripts: [describeTool(), describeTool(), describeTool(), search(), describeTool()],
      reminders: '00G00',
    },
    {
      label: 'three parallel search steps before describing',
      scripts: [
        parallel(search(), search()),
        parallel(search(), search()),
        parallel(search(), search()),
        describeTool(),
        search(),
      ],
      reminders: '00000',
    },
    {
      label: 'three searches with changing results before describing',
      scripts: [search(), search(), search(), describeTool(), search()],
      changingResults: true,
      reminders: '00000',
    },
    {
      label: 'repeated searches without a description',
      scripts: Array.from({ length: 8 }, () => search()),
      reminders: '00G0G00G',
    },
    {
      label: 'returning to the original target after a different target',
      scripts: [
        search(),
        search(),
        search(),
        describeTool(),
        search(OTHER_TARGET),
        describeTool(),
        search(),
        describeTool(),
      ],
      otherTarget: true,
      reminders: '00G0000O',
    },
  ])(
    'sends the expected reminders after $label',
    async ({ scripts, changingResults, otherTarget, reminders }) => {
      let revision = 0
      const { registry } = lookupRegistry({
        otherTarget: otherTarget === true,
        ...(changingResults ? { searchOutput: () => `catalog revision ${++revision}` } : {}),
      })
      const provider = fakeProvider([...scripts, textTurn('done')])
      const opened = await openSession({ provider, registry })
      try {
        await lookupRun(opened)
        const actual = provider.requests.slice(1).map(({ messages }, index) => {
          const assistant = messages.findLastIndex((message) => message.role === 'assistant')
          const results = messages.slice(assistant + 1).filter((message) => message.role === 'tool_result')
          expect(results).toHaveLength(
            scripts[index]?.filter((event) => event.type === 'toolcall_end').length ?? 0,
          )
          const notes = results.flatMap(({ content }) =>
            content.flatMap((block) =>
              block.type === 'text' && block.text.includes('[Repeat reminder]') ? [block.text] : [],
            ),
          )
          return (
            notes
              .map((note) => {
                expect(note).not.toMatch(/lookup_parcel|other_lookup|tool_search|tool_describe|limit/u)
                if (note.includes('schema is already offered')) return 'O'
                expect(note).toContain('identical arguments')
                return 'G'
              })
              .join('') || '0'
          )
        })
        expect(actual).toEqual(reminders.split(''))
      } finally {
        await opened.session.close()
      }
    },
  )

  it.each([
    {
      label: 'parallel lookups',
      scripts: [parallel(search(), describeTool(), search()), search(), parallel(describeTool(), search())],
      count: 6,
      note: 5,
    },
    {
      label: 'a retry before output',
      scripts: [search(), describeTool(), retry('none'), search()],
      count: 3,
      note: 2,
    },
    {
      label: 'an interrupted response retried with fresh output',
      scripts: [search(), describeTool(), retry('call'), search(), describeTool(), search()],
      count: 5,
      note: 4,
    },
    {
      label: 'an interrupted argument stream',
      scripts: [search(), describeTool(), retry('delta'), search(), describeTool(), search()],
      count: 5,
      note: 4,
    },
    {
      label: 'a business call',
      scripts: [search(), describeTool(), toolTurn(TARGET, {}), search(), describeTool(), search()],
      count: 6,
      note: 5,
    },
    {
      label: 'an ambiguous keyword query',
      scripts: [search(), describeTool(), search('lookup'), search(), describeTool(), search()],
      count: 6,
      note: 5,
    },
    {
      label: 'a different offered target',
      scripts: [search(), describeTool(), search(OTHER_TARGET), search(), describeTool(), search()],
      otherTarget: true,
      count: 6,
      note: 5,
    },
    {
      label: 'a mixed-target parallel step',
      scripts: [
        search(),
        describeTool(),
        parallel(search(), search(OTHER_TARGET)),
        search(),
        describeTool(),
        search(),
      ],
      otherTarget: true,
      count: 7,
      note: 6,
    },
    {
      label: 'a missing target',
      scripts: [search('missing_lookup'), describeTool('missing_lookup'), search('missing_lookup')],
      count: 3,
    },
    { label: 'a deferred target', scripts: alternating(), deferred: true, count: 5 },
    {
      label: 'an unsuccessful parallel member',
      scripts: [search(), search(), parallel(search(), describeTool())],
      failDescribe: true,
      count: 4,
    },
    {
      label: 'a longer mixed run',
      scripts: [search(), describeTool(), ...Array.from({ length: 8 }, () => search())],
      count: 10,
      note: 2,
    },
  ])(
    'counts correctly through $label',
    async ({ scripts, deferred, failDescribe, otherTarget, count, note }) => {
      const preset = presetDefaults()
      preset.model.retry.baseDelayMs = 0
      const provider = fakeProvider([...scripts, textTurn('done')])
      const opened = await openSession({
        preset,
        provider,
        registry: lookupRegistry({
          deferred: deferred === true,
          failDescribe: failDescribe === true,
          otherTarget: otherTarget === true,
        }).registry,
      })
      try {
        const rows = await lookupRun(opened)
        expect(rows).toHaveLength(count)
        expect(retainedNotes(rows)).toEqual(note === undefined ? [] : [{ index: note, note: offeredNote }])
        if (deferred)
          expect(provider.requests.every((wire) => !wire.tools.some((tool) => tool.name === TARGET))).toBe(
            true,
          )
        if (failDescribe)
          expect(rows.find((row) => row.origin === 'tool:tool_describe')?.data).toMatchObject({
            isError: true,
          })
      } finally {
        await opened.session.close()
      }
    },
  )

  it('starts the count only after a deferred definition is offered', async () => {
    const { registry } = lookupRegistry({ deferred: true, loadOnDescribe: true })
    const provider = fakeProvider([describeTool(), search(), describeTool(), search(), textTurn('done')])
    const opened = await openSession({ provider, registry })
    try {
      const rows = await lookupRun(opened)
      expect(
        provider.requests.slice(0, 4).map((wire) => wire.tools.some((tool) => tool.name === TARGET)),
      ).toEqual([false, true, true, true])
      expect(retainedNotes(rows)).toEqual([{ index: 3, note: offeredNote }])
    } finally {
      await opened.session.close()
    }
  })

  it.each(['withdrawn', 're-registered'] as const)(
    'drops a target %s after the request was sent',
    async (change) => {
      const { registry, addTarget, removeTarget } = lookupRegistry()
      const provider = fakeProvider([...alternating(), textTurn('done')])
      const infer = provider.infer.bind(provider)
      provider.infer = async function* (wire, options) {
        if (provider.calls === 2) {
          removeTarget()
          if (change === 're-registered') addTarget()
        }
        yield* infer(wire, options)
      }
      const opened = await openSession({ provider, registry })
      try {
        const rows = await lookupRun(opened)
        expect(provider.requests[2]?.tools.map((tool) => tool.name)).toContain(TARGET)
        expect(rows).toHaveLength(5)
        expect(retainedNotes(rows)).toEqual([])
      } finally {
        await opened.session.close()
      }
    },
  )

  it.each([220, 1024])('uses the typed result cap of %d bytes for lookup reminders', async (byteLimit) => {
    const preset = presetDefaults()
    preset.tools.outputMaxBytes = byteLimit
    const registry = lookupRegistry().registry
    const opened = await fixture([...alternating(), textTurn('done')], { deps: { registry, preset } })
    const rows = await lookupRun(opened)
    const third = rows[2]?.data as ToolResult | undefined
    expect(third?.content[0]).toEqual({ type: 'text', text: 'tool search output' })
    for (const row of rows)
      expect((row.data as { deliveredBytes: number }).deliveredBytes).toBeLessThanOrEqual(byteLimit)
    expect(retainedNotes(rows)).toEqual(byteLimit === 220 ? [] : [{ index: 2, note: offeredNote }])
  })

  it.each(['tool_search', 'tool_describe'] as const)(
    'keeps the generic 3/5/8 cadence for %s without echoing input',
    async (name) => {
      const query = 'private_lookup_marker'
      const call = name === 'tool_search' ? search(query) : describeTool(query)
      const provider = fakeProvider([...Array.from({ length: 8 }, () => call), textTurn('done')])
      const opened = await openSession({ provider, registry: lookupRegistry().registry })
      try {
        const seen = retainedNotes(await lookupRun(opened))
        expect(seen.map(({ index }) => index)).toEqual([2, 4, 7])
        for (const { note } of seen) {
          expect(note).toContain('identical arguments')
          expect(note).not.toContain(query)
        }
      } finally {
        await opened.session.close()
      }
    },
  )
})
