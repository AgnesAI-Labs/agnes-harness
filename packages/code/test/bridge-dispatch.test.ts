import { boundToolResult } from '@agnes/core-effects/effects/tool-dispatch'
import type { ToolContext, ToolDef } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { validateBridgeFrame } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { pluginCreatorTools } from '../../base/extensions/plugin-creator/src/index.js'
import { type SkillRuntimeInput, skillsExtension } from '../../base/extensions/skills/src/runtime.js'
import { createBridge } from '../src/extensions/code-mode/bridge.js'
import { bridgeDispatch } from '../src/extensions/code-mode/bridge-dispatch.js'
import { deferred, settles } from '../src/runtime/testkit-utils.js'

it.each(['complete', 'pages', 'stale', 'duplicate', 'oversized-write'])(
  'runs the shipped cell through real candidate tools, output budgets and the bridge: %s',
  async (mode) => {
    const guide = readFileSync(
      new URL('../../base/extensions/plugin-creator/skills/plugin-creator/SKILL.md', import.meta.url),
      'utf8',
    )
    const program = guide.match(/```ts\n([\s\S]*?)\n```/)?.[1]
    if (!program) throw new Error('missing example')
    const candidateId = `candidate-${'a'.repeat(32)}`,
      hash = `sha256-${'b'.repeat(64)}`
    let candidateHash = hash,
      reads = 0,
      written: { action: string; mode?: string; files?: unknown; expectedHash?: string } | undefined
    const sourceFiles = [
      {
        path: 'skills/example/SKILL.md',
        content: `${mode === 'oversized-write' ? '\u0002'.repeat(200_000) : '\ufeff# Example\r\n'}<!-- next-section -->\n`,
      },
      { path: 'other.txt', content: mode === 'complete' ? '中文'.repeat(10_000) : '\u0001'.repeat(100_000) },
      { path: 'empty.txt', content: mode === 'oversized-write' ? '\u0002'.repeat(100_000) : '' },
    ]
    const { ctx } = setup()
    Object.assign(ctx, {
      outputMaxBytes: 4096,
      pluginManage: {
        request: async (input: unknown) => {
          const args = input as { action: string; files?: unknown }
          if (args.action === 'candidate.show') {
            if (++reads === 2 && mode === 'stale') candidateHash = `sha256-${'c'.repeat(64)}`
          } else {
            written = args
          }
          return {
            candidateId,
            candidateHash,
            sourceFiles,
            packageId: 'example',
            state: 'draft',
            baseHash: null,
            reviewHash: null,
            tests: null,
            message: '',
            files: sourceFiles.map((f) => ({ path: f.path, before: null, after: f.content })),
          }
        },
      },
    })
    ctx.tools.invoke = async (name, args) => {
      const tool = pluginCreatorTools.find((tool) => tool.name === name)
      if (!tool) throw new Error('unknown tool')
      const result = boundToolResult(await tool.execute(args as never, ctx), 4096)
      if (mode === 'stale' && reads === 2)
        expect(result).toMatchObject({ isError: true, details: { code: 'E_PACKAGE_PREVIEW_STALE' } })
      expect(result.structured).not.toEqual({ truncated: true })
      expect(Buffer.byteLength(JSON.stringify(result.content))).toBeLessThan(4096)
      if (mode === 'duplicate' && reads === 2 && result.structured && typeof result.structured === 'object')
        Object.assign(result.structured, { offset: 0 })
      return result
    }
    const bridge = createBridge(ctx)
    const invoke = async (name: string, args: unknown) => {
      const response = (await bridge(
        JSON.parse(JSON.stringify(request('bridge.tools.invoke', { name, args }))),
      )) as { error?: { message: string }; result?: unknown }
      expect(validateBridgeFrame(response).ok).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(1048576)
      if (response.error) throw new Error(response.error.message)
      return response.result
    }
    const tools = Object.fromEntries(
      ['plugin_candidate_read', 'plugin_candidate_write'].map((name) => [
        name,
        (args: unknown) => invoke(name, args),
      ]),
    )
    const run = runInNewContext(`(async () => {${program.replace('CANDIDATE_ID', candidateId)}})()`, {
      tools,
      TextEncoder,
    })
    if (['stale', 'duplicate', 'oversized-write'].includes(mode)) {
      await expect(run).rejects.toThrow(
        mode === 'duplicate'
          ? 'Incomplete or changed candidate'
          : mode === 'oversized-write'
            ? 'Full write exceeds'
            : 'internal bridge error',
      )
      expect(written).toBeUndefined()
    } else {
      await expect(run).resolves.toMatchObject({ candidateId, candidateHash: hash })
      // Merge writes only the changed file; unrelated large files stay on the Host.
      expect(written).toMatchObject({ mode: 'merge', expectedHash: hash })
      expect(written?.files).toEqual([
        {
          ...sourceFiles[0],
          content: sourceFiles[0]!.content.replace('<!-- next-section -->', 'A complete small section.'),
        },
      ])
      expect(reads).toBe(
        mode === 'complete'
          ? 1
          : Math.ceil(
              Buffer.byteLength(JSON.stringify({ candidateId, candidateHash: hash, sourceFiles })) / 32768,
            ),
      )
    }
  },
)

const request = (method: string, params: unknown, id: unknown = 7) => ({ jsonrpc: '2.0', id, method, params })
function setup() {
  const ac = new AbortController()
  const calls: unknown[][] = []
  const ctx = {
    signal: ac.signal,
    tools: {
      invoke: async (...args: unknown[]) => {
        calls.push(['invoke', ...args])
        return {
          content: [{ type: 'text', text: 'public' }],
          details: { secret: 'private-ui' },
          structured: { rows: 2 },
        }
      },
      list: () => [],
    },
    subagent: {
      spawn: async (...args: unknown[]) => {
        calls.push(['spawn', ...args])
        return { childKey: 'child' }
      },
      fork: async (...args: unknown[]) => {
        calls.push(['fork', ...args])
        return 'answer'
      },
      collect: async (...args: unknown[]) => {
        calls.push(['collect', ...args])
        return { childKey: 'child', status: 'completed' }
      },
    },
    artifacts: {
      put: async (...args: unknown[]) => {
        calls.push(['put', ...args])
        return { sha256: 'a'.repeat(64), size: 3, mime: 'text/plain' }
      },
      get: async (...args: unknown[]) => {
        calls.push(['get', ...args])
        return new Uint8Array([1, 2, 3])
      },
    },
    plan: {
      set: async (...args: unknown[]) => {
        calls.push(['plan', ...args])
        return 42
      },
    },
    log: Object.fromEntries(
      ['debug', 'info', 'warn', 'error'].map((level) => [level, (text: string) => calls.push([level, text])]),
    ),
  } as unknown as ToolContext
  return { ctx, ac, calls, bridge: createBridge(ctx) }
}
it.each(['text', 'structured', 'failed-text', 'failed-structured'])(
  'executes the shipped candidate edit example through the %s bridge',
  async (mode) => {
    const guide = readFileSync(
      new URL('../../base/extensions/plugin-creator/skills/plugin-creator/SKILL.md', import.meta.url),
      'utf8',
    )
    const program = guide.match(/```ts\n([\s\S]*?)\n```/)?.[1]
    if (!program) throw new Error('missing shipped example')
    const { ctx } = setup()
    let written: unknown
    ctx.tools.invoke = async (name, args) => {
      if (name === 'plugin_candidate_write') written = args
      const value = mode.startsWith('failed')
        ? { state: 'failed' }
        : {
            candidateId: 'CANDIDATE_ID',
            candidateHash: 'hash',
            sourceFiles: [{ path: 'skills/example/SKILL.md', content: '<!-- next-section -->' }],
          }
      return mode.endsWith('structured')
        ? { content: [], structured: value }
        : { content: [{ type: 'text', text: JSON.stringify(value) }] }
    }
    const invoke = (name: string, args: import('@agnes/protocol').JsonValue) =>
      bridgeDispatch(ctx, { jsonrpc: '2.0', id: 1, method: 'bridge.tools.invoke', params: { name, args } })()
    const tools = {
      plugin_candidate_read: (args: import('@agnes/protocol').JsonValue) =>
        invoke('plugin_candidate_read', args),
      plugin_candidate_write: (args: import('@agnes/protocol').JsonValue) =>
        invoke('plugin_candidate_write', args),
    }
    const run = runInNewContext(`(async () => {${program}})()`, { tools, TextEncoder })
    if (mode.startsWith('failed')) {
      await expect(run).rejects.toThrow('Candidate operation refused')
      expect(written).toBeUndefined()
    } else {
      await run
      expect(written).toMatchObject({
        expectedHash: 'hash',
        files: [{ content: 'A complete small section.' }],
      })
    }
  },
)
it('routes all eight methods using rebuilt values and the trusted call signal', async () => {
  const { bridge, calls, ac } = setup()
  const ref = { sha256: 'a'.repeat(64), size: 3, mime: 'text/plain' }
  const inputs = [
    ['bridge.tools.invoke', { name: 'harness_propose', args: { title: 'x' } }, { rows: 2 }],
    [
      'bridge.subagent.spawn',
      { task: 'x', opts: { isolation: 'worktree', budget: 2 } },
      { childKey: 'child' },
    ],
    ['bridge.subagent.fork', { question: 'q', opts: { model: 'm' } }, 'answer'],
    [
      'bridge.subagent.collect',
      { childKey: 'child', opts: { wait: true } },
      { childKey: 'child', status: 'completed' },
    ],
    ['bridge.artifacts.put', { bytes: [1, 2, 3], meta: { mime: 'text/plain' } }, ref],
    ['bridge.artifacts.get', { ref }, [1, 2, 3]],
    ['bridge.plan.set', { items: [{ id: 'x', text: 'work', status: 'todo' }] }, { seq: 42 }],
    ['bridge.log', { level: 'info', message: 'hello' }, null],
  ] as const
  for (const [method, params, result] of inputs) {
    const reply = await bridge(request(method, params))
    expect(reply).toEqual({ jsonrpc: '2.0', id: 7, result })
    expect(validateBridgeFrame(reply).ok).toBe(true)
  }
  expect(calls).toEqual([
    ['invoke', 'harness_propose', { title: 'x' }, { signal: ac.signal }],
    ['spawn', 'x', { isolation: 'worktree', budget: 2 }],
    ['fork', 'q', { model: 'm' }],
    ['collect', 'child', { wait: true }],
    ['put', new Uint8Array([1, 2, 3]), { mime: 'text/plain' }],
    ['get', ref],
    ['plan', [{ id: 'x', text: 'work', status: 'todo' }]],
    ['info', 'hello'],
  ])
  expect(calls[0]).toEqual(['invoke', 'harness_propose', { title: 'x' }, { signal: ac.signal }])
  expect(calls[4]).toEqual(['put', new Uint8Array([1, 2, 3]), { mime: 'text/plain' }])
})
it.each([
  ['bridge.subagent.spawn', { task: 1 }],
  ['bridge.subagent.spawn', { task: 'x', opts: { isolation: 'root' } }],
  ['bridge.subagent.spawn', { task: 'x', opts: { budget: '2' } }],
  ['bridge.subagent.fork', { question: 'q', opts: { actor: 'root' } }],
  ['bridge.subagent.collect', { childKey: 'x', opts: { wait: 'yes' } }],
  ['bridge.artifacts.put', { bytes: [256] }],
  ['bridge.artifacts.put', { bytes: ['1'] }],
  ['bridge.artifacts.get', { ref: { sha256: 'a'.repeat(64), bytes: 3 } }],
  ['bridge.plan.set', { items: [{ id: 'x', text: 'x', status: 'unknown' }] }],
  ['bridge.log', { level: 'constructor', message: 'x' }],
])('refuses malformed parameters for %s before touching the context', async (method, params) => {
  const { bridge, calls } = setup()
  expect(await bridge(request(method, params))).toMatchObject({ error: { code: -32602 } })
  expect(calls).toHaveLength(0)
})
it('never leaks UI-only details and turns tool failure into an error frame', async () => {
  const { bridge, ctx } = setup()
  expect(
    JSON.stringify(await bridge(request('bridge.tools.invoke', { name: 'read', args: {} }))),
  ).not.toContain('private-ui')
  ctx.tools.invoke = async () => ({ content: [{ type: 'text', text: 'private failure' }], isError: true })
  expect(await bridge(request('bridge.tools.invoke', { name: 'read', args: {} }))).toEqual({
    jsonrpc: '2.0',
    id: 7,
    error: { code: -32603, message: 'internal bridge error' },
  })
  ctx.tools.invoke = async () => ({
    content: [],
    isError: true,
    structured: { id: 'run-1', status: 'interrupted' },
  })
  expect(await bridge(request('bridge.tools.invoke', { name: 'workflow', args: {} }))).toMatchObject({
    result: { id: 'run-1', status: 'interrupted' },
  })
})
it('returns the text of a result whose structured part only notes paths, a source or a page', async () => {
  const { bridge, ctx } = setup()
  ctx.tools.invoke = async () => ({
    content: [{ type: 'text', text: 'src/a.ts:1:hit' }],
    structured: {
      schema: 'agh.path-references/1',
      references: [{ kind: 'file', path: 'src/a.ts' }],
      total: 1,
      truncated: false,
    },
  })
  expect(
    await bridge(request('bridge.tools.invoke', { name: 'grep', args: { pattern: 'hit' } })),
  ).toMatchObject({
    result: 'src/a.ts:1:hit',
  })
  const observation = { captureComplete: true, viewComplete: true, version: 'sha256:1' }
  const page = { total_bytes: 9000, offset: 0, length: 4096, next_cursor: 4096, artifact_uri: 'artifact://a' }
  for (const [name, structured] of [
    ['read', { sourceObservation: observation }],
    ['memory_recall', { sourceObservation: observation }],
    ['memory_recall', { ...page, sourceObservation: observation, truncation: { totalBytes: 9000 } }],
    ['read', { pagedSource: true }],
    ['read', { pagedSource: true, ...page }],
    ['web_fetch', { ...page, truncation: { totalBytes: 9000 } }],
    ['web_fetch', { truncation: { totalBytes: 9000 } }],
  ] as const) {
    ctx.tools.invoke = async () => ({ content: [{ type: 'text', text: '1\talpha' }], structured })
    expect(await bridge(request('bridge.tools.invoke', { name, args: {} }))).toMatchObject({
      result: '1\talpha',
    })
  }
  for (const [name, content, structured] of [
    ['harness_propose', [{ type: 'text', text: 'x' }], { rows: 2 }],
    ['custom', [{ type: 'text', text: '120 characters' }], { length: 120 }],
    ['custom', [{ type: 'text', text: 'matched' }], { offset: 32, length: 9 }],
    ['custom', [], { length: 120 }],
    ['custom', [{ type: 'text', text: '120 characters' }], { length: 120, unit: 'chars' }],
    ['custom', [], page],
    ['custom', [{ type: 'text', text: 'x' }], { ...page, artifact_uri: 'https://example.com/a' }],
    ['custom', [{ type: 'text', text: 'x' }], { pagedSource: false }],
    ['custom', [{ type: 'text', text: 'x' }], { truncation: true }],
    ['custom', [{ type: 'text', text: 'x' }], { sourceObservation: { note: 'custom' } }],
    ['custom', [{ type: 'text', text: 'x' }], { ...page, sourceObservation: observation, exitCode: 0 }],
  ] as const) {
    ctx.tools.invoke = async () => ({ content: [...content], structured })
    expect(await bridge(request('bridge.tools.invoke', { name, args: {} }))).toMatchObject({
      result: structured,
    })
  }
})
it('falls back to public text when a tool has no structured result', async () => {
  const { bridge, ctx } = setup()
  ctx.tools.invoke = async () => ({ content: [{ type: 'text', text: 'plain result' }] })
  expect(await bridge(request('bridge.tools.invoke', { name: 'read', args: {} }))).toEqual({
    jsonrpc: '2.0',
    id: 7,
    result: 'plain result',
  })
})
it('cancels in-flight work and refuses subsequent dispatch even if the port ignores cancellation', async () => {
  const { bridge, ctx, ac, calls } = setup()
  const entered = deferred<void>(),
    held = deferred<Awaited<ReturnType<ToolContext['tools']['invoke']>>>()
  ctx.tools.invoke = async () => {
    calls.push(['held'])
    entered.resolve(undefined)
    return held.promise
  }
  const pending = bridge(request('bridge.tools.invoke', { name: 'read', args: {} }))
  try {
    await settles(entered.promise)
    ac.abort()
    expect(await settles(pending)).toMatchObject({ error: { code: -32800 } })
    expect(await bridge(request('bridge.log', { level: 'info', message: 'late' }))).toMatchObject({
      error: { code: -32800 },
    })
    expect(calls).toEqual([['held']])
  } finally {
    held.resolve({ content: [{ type: 'text', text: 'late' }] })
  }
})
it('forwards concurrent calls independently: no internal queue serializes them', async () => {
  const { bridge, ctx } = setup()
  const heldSlow = deferred<Awaited<ReturnType<ToolContext['tools']['invoke']>>>()
  const order: string[] = []
  ctx.tools.invoke = async (
    ...args: unknown[]
  ): Promise<Awaited<ReturnType<ToolContext['tools']['invoke']>>> => {
    const name = args[0] as string
    order.push(`start:${name}`)
    const result =
      name === 'slow'
        ? await heldSlow.promise
        : { content: [{ type: 'text' as const, text: name }], isError: false }
    order.push(`end:${name}`)
    return result
  }
  const slow = bridge(request('bridge.tools.invoke', { name: 'slow', args: {} }, 'slow-id'))
  const fast = await settles(bridge(request('bridge.tools.invoke', { name: 'fast', args: {} }, 'fast-id')))
  // 'fast' resolves while 'slow' is still parked on an unresolved promise: proves the bridge
  // has no homegrown queue that would force the two calls to run one after another.
  expect(fast).toEqual({ jsonrpc: '2.0', id: 'fast-id', result: 'fast' })
  expect(order).toEqual(['start:slow', 'start:fast', 'end:fast'])
  heldSlow.resolve({ content: [{ type: 'text' as const, text: 'slow' }], isError: false })
  expect(await settles(slow)).toEqual({ jsonrpc: '2.0', id: 'slow-id', result: 'slow' })
})

function setupSkillsBridge(skillResources: SkillRuntimeInput) {
  const { ctx } = setup()
  Object.assign(ctx, { session: { key: 'session-code-mode' } })
  const registered: ToolDef[] = []
  extensionFactoryOf(skillsExtension({ skillResources } as unknown as Parameters<typeof skillsExtension>[0]))(
    {
      registerTool(tool: ToolDef) {
        registered.push(tool)
        return () => undefined
      },
      registerHook() {
        return () => undefined
      },
      registerResource() {
        return () => undefined
      },
    } as unknown as ExtensionAPI,
  )
  const boundedResults: Array<Awaited<ReturnType<ToolContext['tools']['invoke']>>> = []
  ctx.tools.list = () => registered
  ctx.tools.invoke = async (name, args) => {
    const tool = registered.find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`unknown tool: ${name}`)
    const raw = await tool.execute(args as never, ctx)
    expect(raw.details).toBeUndefined()
    const bounded = boundToolResult(raw, 4096)
    boundedResults.push(bounded)
    return bounded
  }
  const bridge = createBridge(ctx)
  const invoke = async (name: string, args: Record<string, unknown>, id = 1) => {
    const response = (await bridge(
      JSON.parse(JSON.stringify(request('bridge.tools.invoke', { name, args }, id))),
    )) as { error?: { code: number; message: string }; result?: unknown }
    expect(validateBridgeFrame(response).ok).toBe(true)
    return response
  }
  return { bridge, invoke, boundedResults }
}

const runInSkillWorkspace = async <T>(_sessionKey: string, invoke: () => Promise<T>): Promise<T> => invoke()

it('pages a multi-page Skill through createBridge and boundToolResult using nextOffset and pageKey', async () => {
  const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
  const skillName = 'deploy-playbook'
  const directory = '/workspace/.agents/skills/deploy-playbook'
  const revision = 'b'.repeat(64)
  const sentinel = 'SENTINEL_PAGE_2: run canary check before promotion'
  const skillBody = `${'step 1: verify build\n'.repeat(1650)}\n${sentinel}\n`

  const { bridge, invoke, boundedResults } = setupSkillsBridge({
    list: () => [
      {
        resourceId,
        name: skillName,
        revision,
        sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
        actual: 'ready',
      },
    ],
    read: () => ({ ok: true, content: skillBody, revision, directory }),
    runInWorkspace: runInSkillWorkspace,
  })

  const page1Frame = await invoke('skill_read', { name: skillName }, 1)
  expect(page1Frame.error).toBeUndefined()
  const page1 = page1Frame.result as {
    ok: true
    name: string
    resourceId: string
    revision: string
    directory?: string
    content: string
    offset: number
    totalBytes: number
    nextOffset: number
    pageKey: string
  }
  expect(page1).toMatchObject({
    ok: true,
    name: skillName,
    resourceId,
    revision,
    directory,
    offset: 0,
    totalBytes: Buffer.byteLength(skillBody, 'utf8'),
  })
  expect(page1.nextOffset).toBeGreaterThan(0)
  expect(page1.pageKey).toMatch(/^[a-f0-9]{64}$/u)
  expect(boundedResults[0]?.structured).not.toEqual({ truncated: true })

  const page2Frame = await invoke(
    'skill_read',
    { name: skillName, offset: page1.nextOffset, pageKey: page1.pageKey },
    2,
  )
  expect(page2Frame.error).toBeUndefined()
  const page2 = page2Frame.result as {
    ok: true
    content: string
    offset: number
    totalBytes: number
    nextOffset?: number
    pageKey?: string
  }
  expect(page2.ok).toBe(true)
  expect(page2.offset).toBe(page1.nextOffset)
  expect(page2.content).toContain(sentinel)
  expect(page2).not.toHaveProperty('nextOffset')
  expect(page2).not.toHaveProperty('pageKey')
  expect(page1.content + page2.content).toBe(skillBody)
  expect(bridge.calls()).toEqual([
    { name: 'skill_read', status: 'ok', readOnly: true },
    { name: 'skill_read', status: 'ok', readOnly: true },
  ])
})

it('returns structured CHANGED without a bridge error when a Skill mutates mid-pagination', async () => {
  const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
  const skillName = 'deploy-playbook'
  let revision = 'b'.repeat(64)
  let skillBody = 'step 1: verify build\n'.repeat(1700)

  const { bridge, invoke } = setupSkillsBridge({
    list: () => [
      {
        resourceId,
        name: skillName,
        revision,
        sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
        actual: 'ready',
      },
    ],
    read: () => ({ ok: true, content: skillBody, revision }),
    runInWorkspace: runInSkillWorkspace,
  })

  const page1 = (await invoke('skill_read', { name: skillName }, 1)).result as {
    nextOffset: number
    pageKey: string
  }

  revision = 'c'.repeat(64)
  const changedRevisionFrame = await invoke(
    'skill_read',
    { name: skillName, offset: page1.nextOffset, pageKey: page1.pageKey },
    2,
  )
  expect(changedRevisionFrame.error).toBeUndefined()
  expect(changedRevisionFrame.result).toEqual({ ok: false, name: skillName, code: 'CHANGED' })

  revision = 'b'.repeat(64)
  skillBody = `${skillBody}mutated`
  const changedBodyFrame = await invoke(
    'skill_read',
    { name: skillName, offset: page1.nextOffset, pageKey: page1.pageKey },
    3,
  )
  expect(changedBodyFrame.error).toBeUndefined()
  expect(changedBodyFrame.result).toEqual({ ok: false, name: skillName, code: 'CHANGED' })
  expect(bridge.calls()).toEqual([
    { name: 'skill_read', status: 'ok', readOnly: true },
    { name: 'skill_read', status: 'error', readOnly: true },
    { name: 'skill_read', status: 'error', readOnly: true },
  ])
})

it('keeps worst-case 32 KiB escapable UTF-8 Skill pages within structured JSON and bridge frame caps', async () => {
  const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
  const skillName = 'deploy-playbook'
  const revision = 'b'.repeat(64)
  const worstBody = `${'界😀'}${'\u0001'.repeat(31_500)}${'界😀\u0002'.repeat(500)}`

  const { invoke, boundedResults } = setupSkillsBridge({
    list: () => [
      {
        resourceId,
        name: skillName,
        revision,
        sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
        actual: 'ready',
      },
    ],
    read: () => ({
      ok: true,
      content: worstBody,
      revision,
      directory: '/workspace/.agents/skills/deploy-playbook',
    }),
    runInWorkspace: runInSkillWorkspace,
  })

  let offset = 0
  let pageKey: string | undefined
  let collected = ''
  let pages = 0
  while (true) {
    const startLen = boundedResults.length
    const args: Record<string, unknown> =
      pageKey === undefined ? { name: skillName } : { name: skillName, offset, pageKey }
    const frame = await invoke('skill_read', args, 10 + pages)
    expect(frame.error).toBeUndefined()
    const bounded = boundedResults[startLen]
    expect(bounded?.structured).not.toEqual({ truncated: true })
    expect(Buffer.byteLength(JSON.stringify(bounded?.structured), 'utf8')).toBeLessThan(262_144)
    expect(Buffer.byteLength(JSON.stringify(frame), 'utf8')).toBeLessThan(1_048_576)
    const part = frame.result as { ok: true; content: string; nextOffset?: number; pageKey?: string }
    expect(part.ok).toBe(true)
    collected += part.content
    pages++
    if (part.nextOffset === undefined) {
      expect(part).not.toHaveProperty('pageKey')
      break
    }
    expect(part.pageKey).toMatch(/^[a-f0-9]{64}$/u)
    offset = part.nextOffset
    pageKey = part.pageKey
  }
  expect(pages).toBeGreaterThanOrEqual(2)
  expect(collected).toBe(worstBody)
})

it('pages skill_read_file, passes binary artifact refs, and returns structured UNTRUSTED_REVISION through the bridge', async () => {
  const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
  const revision = 'b'.repeat(64)
  const fileBody = `${'line of guide\n'.repeat(2600)}FILE_SENTINEL_PAGE_2\n`

  const { bridge, invoke } = setupSkillsBridge({
    list: () => [],
    read: () => ({ ok: false, code: 'NOT_FOUND' }),
    readFile: (id, expectedRevision, relativePath) => {
      if (id !== resourceId || expectedRevision !== revision) return { ok: false, code: 'UNTRUSTED_REVISION' }
      if (relativePath === 'diagram.png')
        return { ok: true, bytes: new Uint8Array([1, 2, 3]), mime: 'image/png', binary: true }
      if (relativePath === 'references/guide.md')
        return { ok: true, content: fileBody, mime: 'text/markdown' }
      return { ok: false, code: 'NOT_FOUND' }
    },
    runInWorkspace: runInSkillWorkspace,
  })

  const file1Frame = await invoke(
    'skill_read_file',
    { resourceId, expectedRevision: revision, relativePath: 'references/guide.md' },
    1,
  )
  expect(file1Frame.error).toBeUndefined()
  const file1 = file1Frame.result as {
    ok: true
    resourceId: string
    relativePath: string
    content: string
    offset: number
    totalBytes: number
    nextOffset: number
  }
  expect(file1).toMatchObject({
    ok: true,
    resourceId,
    relativePath: 'references/guide.md',
    offset: 0,
    totalBytes: Buffer.byteLength(fileBody, 'utf8'),
  })
  expect(file1.nextOffset).toBeGreaterThan(0)

  const file2Frame = await invoke(
    'skill_read_file',
    {
      resourceId,
      expectedRevision: revision,
      relativePath: 'references/guide.md',
      offset: file1.nextOffset,
    },
    2,
  )
  expect(file2Frame.error).toBeUndefined()
  const file2 = file2Frame.result as { ok: true; content: string; nextOffset?: number }
  expect(file2.ok).toBe(true)
  expect(file2.content).toContain('FILE_SENTINEL_PAGE_2')
  expect(file2).not.toHaveProperty('nextOffset')
  expect(file1.content + file2.content).toBe(fileBody)

  const binaryFrame = await invoke(
    'skill_read_file',
    { resourceId, expectedRevision: revision, relativePath: 'diagram.png' },
    3,
  )
  expect(binaryFrame.error).toBeUndefined()
  expect(binaryFrame.result).toEqual({
    ok: true,
    resourceId,
    relativePath: 'diagram.png',
    artifact: true,
    ref: { sha256: 'a'.repeat(64), size: 3, mime: 'text/plain' },
    mime: 'image/png',
  })

  const mismatchFrame = await invoke(
    'skill_read_file',
    { resourceId, expectedRevision: 'f'.repeat(64), relativePath: 'references/guide.md' },
    4,
  )
  expect(mismatchFrame.error).toBeUndefined()
  expect(mismatchFrame.result).toEqual({
    ok: false,
    resourceId,
    relativePath: 'references/guide.md',
    code: 'UNTRUSTED_REVISION',
  })
  expect(bridge.calls()).toEqual([
    { name: 'skill_read_file', status: 'ok', readOnly: true },
    { name: 'skill_read_file', status: 'ok', readOnly: true },
    { name: 'skill_read_file', status: 'ok', readOnly: true },
    { name: 'skill_read_file', status: 'error', readOnly: true },
  ])
})

import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
