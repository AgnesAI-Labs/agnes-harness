import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { type LedgerRow, parseLedgerSummary, type RunBootLocalOptions } from '../lib/agh-host.js'
import { textTurn } from '../lib/control.js'
import { kernelOwners } from '../lib/darwin-supervision.js'
import { gatewayResult } from '../lib/gateway-result.js'
import { posixGroups, superviseHost } from '../lib/host-process.js'
import { type EvalApiProtocol, type EvalProxyHandle, startEvalProxy } from '../lib/proxy.js'
import { cacheRatio } from '../lib/report-render.js'
import { createTurnHandle, handleOwners } from '../lib/turn-handle.js'
import { exchange, runtime, scratch } from './proxy-fixture.js'

describe('proxy transport without sockets', () => {
  it('requires an explicit upstream credential before opening the proxy or calling transport', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'provider-fixture')
    vi.stubEnv('EVAL_TEST_UNSET_CREDENTIAL', undefined)
    const transport = vi.fn<typeof fetch>()
    const dir = join(scratch(), 'runtime')
    const options = { transport, usageLogPath: join(dir, 'usage'), errorsLogPath: join(dir, 'errors') }
    try {
      await expect(startEvalProxy(options)).rejects.toThrow('--api-key-env')
      await expect(startEvalProxy({ ...options, apiKeyEnv: 'EVAL_TEST_UNSET_CREDENTIAL' })).rejects.toThrow(
        'EVAL_TEST_UNSET_CREDENTIAL',
      )
      expect(transport).not.toHaveBeenCalled()
      expect(existsSync(dir)).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('preserves auxiliary body and starts latency after semaphore admission', async () => {
    const gate = Promise.withResolvers<void>(),
      started = Promise.withResolvers<void>()
    const bodies: unknown[] = []
    let clock = 0
    const rt = runtime(
      async (_url, opts) => {
        bodies.push(JSON.parse(String(opts?.body)))
        if (bodies.length === 1) {
          started.resolve()
          await gate.promise
        }
        return Response.json({
          usage: { input_tokens: 8, output_tokens: 3, input_tokens_details: { cached_tokens: 4 } },
        })
      },
      () => clock,
    )
    const aux = { model: 'fast', max_tokens: 128, stream: false }
    const first = exchange(rt, '1', aux)
    await started.promise
    const second = exchange(rt, '2', aux)
    await new Promise<void>((resolve) => setImmediate(resolve))
    clock = 70
    gate.resolve()
    await Promise.all([first.done, second.done])
    expect(bodies).toEqual([aux, aux])
    expect(rt.rows.map((r) => r.latencyMs)).toEqual([70, 0])
    expect(rt.rows[0]?.reasoningEffort).toBe('unset')
    expect(rt.rows[0]).toMatchObject({ promptTokens: 8, cachedTokens: 4, completionTokens: 3, costUsd: null })
    expect(cacheRatio(rt.rows)).toMatchObject({ ratio: 0.5, inputTokens: 16, costMeasured: 0, costUsd: null })
  })
  it('captures effective controls for the first registered control task regardless of arrival order', async () => {
    const rt = runtime(
      async () => Response.json({}),
      () => 0,
      true,
    )
    rt.registerTask('test', 'one')
    await exchange(rt, 'two', { model: 'other' }).done
    await exchange(rt, 'one', { model: 'control', reasoning_effort: 'high', messages: [] }).done
    expect(rt.fingerprint().inferenceControls).toEqual({ model: 'control', reasoning_effort: 'high' })
  })
  it('does not retry a broken stream after SSE delivery', async () => {
    let calls = 0,
      part = 0
    const rt = runtime(async () => {
      calls++
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (part++ === 0) controller.enqueue(new TextEncoder().encode('data: {}\n\n'))
            else controller.error(new Error('cut stream'))
          },
        }),
      )
    })
    const r = exchange(rt, '1', { model: 'm', stream: true })
    await r.done
    expect(r.sink.bytes).toBeGreaterThan(0)
    expect(calls).toBe(1)
    expect(r.sink.destroyed).toBe(true)
    expect(r.sink.status).toBe(200)
    expect(r.sink.requestId).toBeTruthy()
    expect(rt.rows).toMatchObject([{ requestId: r.sink.requestId, status: 599 }])
  })
  it('counts and aborts incomplete requests, then seals the task', async () => {
    const started = Promise.withResolvers<void>()
    const rt = runtime(async (_url, opts) => {
      started.resolve()
      return new Promise<Response>((_, reject) =>
        opts?.signal?.addEventListener('abort', () => reject(new Error('drain')), { once: true }),
      )
    })
    const request = exchange(rt, '1', { model: 'm' })
    await started.promise
    expect(await rt.drain('http://localhost/run/test/1/v1', 0)).toEqual({ incomplete: 1 })
    await request.done
    expect(
      await (async () => {
        const r = exchange(rt, '1', {}, 'old')
        await r.done
        return r.sink.status
      })(),
    ).toBe(401)
    expect(rt.rows.length).toBe(1)
  })
})
it('rejects missing, mismatched and unregistered proxy credentials before forwarding', async () => {
  let forwarded = 0
  const rt = runtime(async () => {
    forwarded++
    return Response.json({})
  })
  const one = rt.registerTask('test', 'one')
  const two = rt.registerTask('test', 'two')
  expect(one.credential).not.toEqual(two.credential)
  for (const [id, token] of [
    ['one', null],
    ['one', ''],
    ['two', one.credential],
    ['unregistered', two.credential],
  ] as const) {
    const r = exchange(rt, id, {}, token)
    await r.done
    expect(r.sink.status).toBe(401)
  }
  expect(forwarded).toBe(0)
  const ok = exchange(rt, 'one', {}, one.credential)
  await ok.done
  expect(rt.rows[0]).toMatchObject({ usageReported: false, promptTokens: null, costUsd: null })
  expect(cacheRatio(rt.rows)).toMatchObject({ requests: 1, usageReported: 0, ratio: null })
})
it('drains queued and backoff requests with exactly one terminal row each', async () => {
  const started = Promise.withResolvers<void>()
  const rt = runtime(async () => {
    started.resolve()
    return new Response('', { status: 503 })
  })
  const first = exchange(rt, 'one', {}),
    second = exchange(rt, 'two', {})
  await started.promise
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect((await rt.drain(undefined, 0)).incomplete).toBe(2)
  expect(rt.rows.map((r) => r.taskId).sort()).toEqual(['one', 'two'])
  expect(rt.rows.every((r) => !r.usageReported && r.status === 599)).toBe(true)
  await Promise.all([first.done, second.done])
})
it.each([400, 422, 429, 503])('keeps gateway HTTP %i in the correct outcome class', async (status) => {
  const mocked = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }))
  try {
    expect(await gatewayResult('http://fixture.invalid', {}, 'openai-completions')).toEqual({
      ok: false,
      status,
      outcome: status === 400 || status === 422 ? 'REQUEST_CONTRACT_HTTP_' + status : 'UPSTREAM_TRANSPORT',
    })
  } finally {
    mocked.mockRestore()
  }
})
it.runIf(posixGroups)('stops an owned detached group before the worker workspace is disposed', async () => {
  const owner = randomUUID()
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    const {spawn}=require('node:child_process')
    const idle=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'})
    process.send({group:idle.pid})
    setInterval(()=>{},1000)
  `,
    ],
    {
      env: { ...process.env, AGH_EVAL_TURN_OWNER: owner },
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    },
  )
  const supervisor = superviseHost(child, owner)
  const exited = once(child, 'exit')
  try {
    const [message] = await once(child, 'message')
    expect(message.group).toBeGreaterThan(1)
    supervisor.kill()
    await exited
    await supervisor.confirm()
    const live = execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .some((line) => {
        const [group, state] = line.trim().split(/\s+/)
        return Number(group) === message.group && !/^[ZX]|E/.test(state ?? '')
      })
    expect(live).toBe(false)
  } finally {
    await supervisor.confirm()
  }
})

it.each(['finish', 'abort'])(
  'accounts for a delayed body on drain (%s) without capturing unsent wire',
  async (action) => {
    const forward = vi.fn(async () => Response.json({}))
    const rt = runtime(forward, () => 0, true)
    const body = new PassThrough()
    const call = exchange(rt, 'slow', body)
    body.write('{')
    const draining = rt.drain('http://localhost/run/test/slow/v1', action === 'abort' ? 0 : 1000)
    if (action === 'finish') body.end('}')
    expect(await draining).toEqual({ incomplete: action === 'abort' ? 1 : 0 })
    expect(rt.rows).toHaveLength(1)
    expect(rt.rows[0]).toMatchObject({
      taskId: 'slow',
      status: action === 'abort' ? 599 : 410,
      usageReported: false,
    })
    expect(forward).not.toHaveBeenCalled()
    expect(() => rt.fingerprint()).toThrow('Missing')
    await call.done
  },
)

it('requires a complete assistant turn or a function call from the selected gateway protocol', async () => {
  const chat = {
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'No applicable function' } }],
  }
  const responses = {
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'refusal', refusal: 'No applicable function' }],
      },
    ],
  }
  const mocked = vi.spyOn(globalThis, 'fetch')
  try {
    for (const [api, data, expected] of [
      ['openai-completions', chat, true],
      ['openai-responses', responses, true],
      ['openai-completions', responses, false],
      ['openai-responses', chat, false],
      ['openai-completions', { choices: [] }, false],
      ['openai-completions', { choices: [{}] }, false],
      ['openai-completions', { choices: [{ ...chat.choices[0], finish_reason: 'length' }] }, false],
      ...[{}, { id: '  ' }, { id: 'call-1' }].map(
        (id) =>
          [
            'openai-completions' as const,
            {
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    tool_calls: [{ ...id, type: 'function', function: { name: 'f', arguments: '{}' } }],
                  },
                },
              ],
            },
            id.id === 'call-1',
          ] as const,
      ),
      ...[{}, { call_id: ' ' }].map(
        (id) =>
          [
            'openai-responses' as const,
            { ...responses, output: [{ type: 'function_call', ...id, name: 'f', arguments: '{}' }] },
            false,
          ] as const,
      ),
      ['openai-responses', { ...responses, status: 'failed' }, false],
      ['openai-responses', { ...responses, output: [] }, false],
      ['openai-responses', { ...responses, output: [{}] }, false],
      [
        'openai-responses',
        {
          ...responses,
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [
                { type: 'refusal', refusal: 'No applicable function' },
                { type: 'output_text', text: '' },
              ],
            },
          ],
        },
        false,
      ],
      ['openai-responses', { ...responses, output: [{ type: 'reasoning' }] }, false],
      [
        'openai-responses',
        { ...responses, output: [{ type: 'function_call', call_id: 'call-1', name: 'f', arguments: '{}' }] },
        true,
      ],
    ] as const) {
      mocked.mockResolvedValueOnce(Response.json(data))
      const r = await gatewayResult('http://fixture.invalid', {}, api)
      expect(r.ok).toBe(expected)
      if (!r.ok) expect(r.outcome).toBe('REQUEST_CONTRACT_RESPONSE')
    }
  } finally {
    mocked.mockRestore()
  }
})

it.each(['openai-completions', 'openai-responses'] as const)(
  'scores capped control text on %s',
  async (api: EvalApiProtocol) => {
    const chat = api === 'openai-completions'
    const payload = chat
      ? { choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'Paris' } }] }
      : {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [
            { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'scratchpad. ' }] },
            {
              type: 'message',
              status: 'incomplete',
              role: 'assistant',
              content: [
                { type: 'output_text', text: 'Pa' },
                { type: 'output_text', text: 'ris' },
                { type: 'refusal', refusal: 'not answer text' },
                { type: 'output_text', text: '' },
              ],
            },
          ],
        }
    const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(payload))
    try {
      const proxy = { api, drain: async () => ({ incomplete: 0 }) } as EvalProxyHandle
      const opts = {
        prompt: 'Capital?',
        proxyRunBaseUrl: 'http://fixture.invalid',
        proxyCredential: 'test',
      } as RunBootLocalOptions
      expect(await textTurn(opts, proxy, '')).toMatchObject({
        outcome: 'completed',
        response: 'Paris',
        stopReason: chat ? 'length' : 'max_output_tokens',
        infraFailed: null,
      })
      expect((await gatewayResult('http://fixture.invalid', {}, api)).ok).toBe(false)
      const refusal = 'I cannot answer that.'
      mocked.mockResolvedValueOnce(
        Response.json(
          chat
            ? { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: null, refusal } }] }
            : {
                status: 'completed',
                output: [
                  { type: 'reasoning', content: [{ type: 'output_text', text: 'internal' }] },
                  {
                    type: 'message',
                    role: 'assistant',
                    content: [
                      { type: 'refusal', refusal: 'I cannot ' },
                      { type: 'refusal', refusal: 'answer that.' },
                    ],
                  },
                ],
              },
        ),
      )
      expect(await textTurn(opts, proxy, '')).toMatchObject({
        outcome: 'completed',
        response: refusal,
        stopReason: 'completed',
      })
      if (!chat) {
        for (const content of [
          [
            { type: 'output_text', text: '' },
            { type: 'output_text', text: ' ' },
          ],
          [{ type: 'output_text', text: 3 }],
        ]) {
          mocked.mockResolvedValueOnce(
            Response.json({
              ...payload,
              output: [
                { type: 'reasoning', content: [{ type: 'output_text', text: 'hidden' }] },
                { type: 'message', role: 'assistant', content },
              ],
            }),
          )
          expect(await textTurn(opts, proxy, '')).toMatchObject({
            response: '',
            outcome: 'REQUEST_CONTRACT_RESPONSE',
          })
        }
        mocked.mockResolvedValueOnce(
          Response.json({ ...payload, incomplete_details: { reason: 'content_filter' } }),
        )
        expect((await gatewayResult('http://fixture.invalid', {}, api, 'text')).ok).toBe(false)
      }
    } finally {
      mocked.mockRestore()
    }
  },
)

it('uses the failed main inference receipt when Pi redacts its status, including broken 2xx streams', () => {
  const row = (type: string, data: Record<string, unknown>, lane = 'main'): LedgerRow => ({
    type,
    data,
    lane,
    ts: '',
    seq: 1,
    origin: null,
  })
  const end = row('turn/end', { reason: 'error', error: { code: 'TRANSPORT', message: 'status=?' } })
  const receipt = (status: number) => [
    row('cost/ledger', {
      purpose: 'inference',
      effectId: 'req',
      interrupted: true,
      response: { status, headers: { 'x-request-id': 'wire' } },
    }),
    row('effect/settled', { effectId: 'req', outcome: 'error' }),
    row(
      'cost/ledger',
      { purpose: 'inference', effectId: 'aux', interrupted: true, response: { status: 503 } },
      'fast',
    ),
    end,
  ]
  for (const status of [400, 422]) {
    expect(parseLedgerSummary(receipt(status))).toMatchObject({
      contractOutcome: 'REQUEST_CONTRACT_HTTP_' + status,
      infraFailed: null,
    })
    expect(parseLedgerSummary([end], [{ id: 'wire', status }]).contractOutcome).toBe(
      'REQUEST_CONTRACT_HTTP_' + status,
    )
  }
  expect(parseLedgerSummary(receipt(200))).toMatchObject({
    contractOutcome: undefined,
    infraFailed: { reason: 'UPSTREAM_TRANSPORT', status: 200 },
  })
  expect(
    parseLedgerSummary(receipt(200), [
      { id: 'other', status: 422 },
      { id: 'wire', status: 599 },
    ]),
  ).toMatchObject({
    contractOutcome: undefined,
    infraFailed: { reason: 'UPSTREAM_TRANSPORT', status: 200 },
  })
  expect(parseLedgerSummary([...receipt(400), row('turn/start', {}), end]).contractOutcome).toBeUndefined()
})

it.runIf(posixGroups).each(['environment', 'native process after handle close'])(
  'reaps an orphaned idle process in a separate session via %s',
  { timeout: 45_000 },
  async (kind) => {
    const owner = randomUUID()
    // The fixture bounds its own lifetime even if the supervisor under test fails.
    const intermediate = `const {spawn}=require('node:child_process')
    const leaf = spawn(process.execPath,['-e','setTimeout(()=>{},15000)'], {detached:true,stdio:'ignore'})
    console.log(leaf.pid)
    leaf.unref()`
    const handle = kind !== 'environment' ? createTurnHandle(realpathSync(scratch()), owner) : undefined
    const native = `import os
${handle ? 'os.close(3)' : ''}
pid = os.fork()
if pid == 0:
    os.close(1)
    os.setsid()
    os.execv('/bin/sleep', ['sleep','15'])
print(pid, flush=True)`
    const program = kind === 'environment' ? process.execPath : 'python3'
    const params = kind === 'environment' ? ['-e', intermediate] : ['-c', native]
    const helper = new URL('../lib/host-process.ts', import.meta.url).href
    const worker = `import {execFileSync,spawn} from 'node:child_process'
    import {reportDetachedGroups} from ${JSON.stringify(helper)}
    reportDetachedGroups()
    const inherited = execFileSync(process.execPath,['-p','process.env.AGH_EVAL_TURN_OWNER'],{env:{},encoding:'utf8'})
    if (inherited.trim() !== process.env.AGH_EVAL_TURN_OWNER) throw Error('Missing synchronous launch ownership')
    const child = spawn(${JSON.stringify(program)}, ${JSON.stringify(params)}, {cwd:${JSON.stringify(handle ? dirname(handle) : undefined)},env:{PYTHONDONTWRITEBYTECODE:'1'},stdio:['ignore','pipe','inherit']})
    child.stdout.on('data', (b)=>process.send({leaf:Number(b)}))`
    const child = spawn(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', worker],
      {
        detached: true,
        env: { ...process.env, AGH_EVAL_TURN_OWNER: owner, AGH_EVAL_TURN_HANDLE: handle },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      },
    )
    const supervisor = superviseHost(child, owner, handle)
    const ended = once(child, 'exit')
    const message = once(child, 'message')
    const cleanup = (pid: number) => {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
      }
    }
    let leaf: number | undefined
    try {
      const [msg] = await Promise.race([
        message,
        ended.then(() => {
          throw new Error('Fixture exited before reporting PID')
        }),
      ])
      leaf = msg.leaf
      expect(leaf).toBeGreaterThan(1)
      await ended
      // No group IPC was sent for the grandchild. Its PGID is its own and its parent is no longer the fixture.
      const identity = execFileSync('/bin/ps', ['-p', String(leaf), '-o', 'ppid=,pgid='], {
        encoding: 'utf8',
      })
        .trim()
        .split(/\s+/)
        .map(Number)
      expect(identity[1]).toBe(leaf)
      expect(identity[0]).not.toBe(child.pid)
      if (handle) {
        expect(handleOwners(handle, []).handles).not.toContain(leaf)
        expect(handleOwners(handle, [dirname(handle)]).privateFiles).toContain(leaf)
        expect(kernelOwners(owner)).toContain(leaf)
      }
      supervisor.kill()
      await supervisor.confirm()
      const listing = execFileSync('/bin/ps', ['-axo', 'pid=,stat='], { encoding: 'utf8' })
      expect(
        listing
          .trim()
          .split('\n')
          .some((line) => {
            const [pid, state] = line.trim().split(/\s+/)
            return Number(pid) === leaf && !/^[ZX]|E/.test(state ?? '')
          }),
      ).toBe(false)
      leaf = undefined
    } finally {
      if (leaf) cleanup(leaf)
      await supervisor.confirm()
    }
  },
)
