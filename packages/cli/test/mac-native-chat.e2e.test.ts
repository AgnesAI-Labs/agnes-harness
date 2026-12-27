import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import type { WireEvent } from '@agnes/ai'
import { readDaemonDiscovery, resolveDaemonScope } from '@agnes/daemon'
import { initializeHome } from '@agnes/host'
import { demoProvider } from '@agnes/package-manager'
import { type ModelRecord, validateAgainst } from '@agnes/protocol'
import { ComputerAction } from '@agnes/protocol/gen/agnes-v1'
import { createClient, memoryJournal } from '@agnes/sdk'
import { expect, it } from 'vitest'
import {
  calibrate,
  calibrationReport,
  calibrationRequest,
  validateCalibration,
} from './fixtures/mac-chat-calibration.js'
import { compileMacChat, macChatSample, poem } from './fixtures/mac-chat-schema.js'

type ProviderMessage = {
  role: string
  content?: unknown
}

const isolated = process.env.AGH_CUA_MACOS_CHAT === 'isolated'
const live = process.env.AGH_CUA_MACOS_CHAT === 'calibrate'
// A refusal can be translated or redacted in model-visible text. Use only the
// matching settled timeline entry. Never interpret AX text as a failure code.
function sampleFailure(method: string, index: number, rows: readonly (ComputerAction | undefined)[]) {
  const row = rows[index]
  if (row?.phase !== 'settled' || row.action !== method || !validateAgainst(ComputerAction, row).ok)
    return 'INVALID_SAMPLE_RESULT'
  return [row.action, row.errorCode ?? 'INVALID_SAMPLE_RESULT', row.outcome].filter(Boolean).join(' ')
}

async function chatProvider(action?: Awaited<ReturnType<typeof calibrate>>) {
  let isolationExplained = false
  let failure: { method: string; index: number } | undefined
  const sample = macChatSample(action)
  const methods = sample.methods
  let expectedWrite: unknown
  const server = createServer(async (req, res) => {
    if (new URL(req.url ?? '/', 'http://fixture').pathname === '/v1/models') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }))
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    if (!chunks.length) {
      res.writeHead(204).end()
      return
    }
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      model: string
      messages: ProviderMessage[]
      tools?: Array<{
        function: { name: string; parameters: Record<string, unknown>; description: string }
      }>
    }
    const tool = body.tools?.find((t) => t.function.name === 'computer_use')?.function
    let accepts: ReturnType<typeof compileMacChat> | undefined
    try {
      accepts = tool && compileMacChat(tool)
    } catch (error) {
      methods.push(`invalid Mac schema: ${String(error)}`)
      res.writeHead(400).end('Invalid Mac tool schema')
      return
    }
    const results = body.messages.filter((m) => m.role === 'tool')
    const result = results.at(-1)?.content
    if (
      body.tools?.some((t) => t.function.name === 'computer_use') &&
      JSON.stringify(body.messages).includes('Computer Use is configured but is not offered')
    )
      methods.push('contradictory prompt')
    let input: ReturnType<typeof sample.turn>
    try {
      // Title generation uses the same provider without tools or tool results.
      // It must never advance the sample operation sequence.
      if (!tool && !results.length) input = undefined
      else if (results.length !== methods.length) throw Error('Unexpected sample result count')
      else if (isolated && results.length) {
        isolationExplained =
          typeof result === 'string' &&
          /INPUT_ISOLATED.*release.*check again/s.test(result) &&
          !/status menu|menu bar|DEVICE_UNAVAILABLE/i.test(result)
        input = undefined
      } else input = sample.turn(result)
      if (input && !accepts?.(input)) throw Error('Invalid advertised method')
      if (input?.method === 'setValue') expectedWrite = input
    } catch {
      failure ??= { method: methods.at(-1) ?? 'initial', index: methods.length - 1 }
      res.writeHead(400).end('Invalid sample result')
      return
    }
    const finished = !input
    const delta = finished
      ? { content: 'finished' }
      : {
          ...(input?.method === 'setValue' ? { content: '```agh-draft\n' + poem + '\n```' } : {}),
          tool_calls: [
            {
              index: 0,
              id: 'call-' + results.length,
              type: 'function',
              function: { name: 'computer_use', arguments: JSON.stringify(input) },
            },
          ],
        }
    const event = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    )
    res.end(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta: {}, finish_reason: finished ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`,
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing provider address')
  return {
    methods,
    failure: () => failure,
    isolationExplained: () => isolationExplained,
    matches: (input: unknown) => !!expectedWrite && isDeepStrictEqual(input, expectedWrite),
    baseUrl: `http://127.0.0.1:${address.port}/v1`,

    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

const cli = fileURLToPath(new URL('../dist/local/agnes.mjs', import.meta.url))
it('reports only settled sample outcomes at the failed step without leaking arbitrary text', () => {
  const busy = { action: 'setValue', phase: 'settled', outcome: 'not_sent', errorCode: 'USER_BUSY' } as const
  expect(sampleFailure('setValue', 0, [busy])).toBe('setValue USER_BUSY not_sent')
  expect(sampleFailure('setValue', 1, [busy])).toBe('INVALID_SAMPLE_RESULT')
  expect(sampleFailure('getState', 0, [busy])).toBe('INVALID_SAMPLE_RESULT')
  expect(sampleFailure('setValue', 0, [{ ...busy, phase: 'executing' }])).toBe('INVALID_SAMPLE_RESULT')
  expect(sampleFailure('setValue', 0, [{ ...busy, errorCode: 'private' } as unknown as ComputerAction])).toBe(
    'INVALID_SAMPLE_RESULT',
  )
})

it('offline calibration rejects extra actions, other targets and unknown fields', async () => {
  const request = calibrationRequest('private-route', 'private-model')
  expect(request.model).toBe('private-model')
  expect(request.tools.map((tool) => tool.name)).toEqual(['computer_use'])
  expect(JSON.stringify(request.messages)).not.toContain('private-route')
  const params = { appHandle: 'sample', windowId: 'a', snapshotId: 's1', elementId: 'editor1', value: poem }
  const action = { name: 'computer_use', args: { method: 'setValue', params } }
  async function* stream(calls: (typeof action)[]): AsyncGenerator<WireEvent> {
    for (const call of calls)
      yield { type: 'toolcall_end', call: { ...call, ordinal: 0, toolUseId: 'private' } }
    yield {
      type: 'usage',
      tokens: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
      creditSource: 'estimated',
      response: { model: 'private-version' },
    }
    yield { type: 'done', reason: 'toolUse' }
  }
  const model = { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } as ModelRecord
  const report = calibrationReport()
  const validated = await validateCalibration(stream([action]), model, report)
  expect(report).toMatchObject({ toolCalls: 1, inputTokens: 20, outputTokens: 10, estimatedUsd: 0.00004 })
  expect(JSON.stringify(report)).not.toContain('private')
  for (const calls of [
    [],
    [action, action],
    [{ ...action, name: 'shell' }],
    ...[{ windowId: 'b' }, { value: 'other' }, { extra: true }].map((change) => [
      { ...action, args: { ...action.args, params: { ...params, ...change } } },
    ]),
  ])
    await expect(validateCalibration(stream(calls), model, calibrationReport())).rejects.toThrow()
  const sample = macChatSample(validated)
  expect(sample.turn()).toEqual({ method: 'findApps', params: { query: 'AGH Computer Use' } })
  expect(() =>
    sample.turn('<untrusted>[{"isRunning":true,"id":"selected","identity":"other"}]</untrusted>'),
  ).toThrow()
})

it.skipIf(process.env.AGH_CUA_MACOS_CHAT !== '1' && !isolated)(
  'uses the shipped desktop plugin in an attended daemon session with the installed sample only',
  () => runSample(),
  110000,
)

it.skipIf(!live)(
  '05A live calibration of one synthetic editor decision with scripted AppKit verification',
  async () => {
    const report = calibrationReport()
    try {
      await runSample(report)
      report.stage = 'complete'
    } catch {
      throw Error(`05A calibration failed at ${report.stage}`)
    } finally {
      console.info(`AGH_CUA_05A ${JSON.stringify(report)}`)
    }
  },
  165000,
)

async function runSample(report?: ReturnType<typeof calibrationReport>) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'aghchat-'))
  const workspace = join(home, 'workspace')
  initializeHome(home)
  mkdirSync(workspace)
  const dir = join(home, 'profiles/local-dev')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'profile.yaml'), JSON.stringify({ name: 'local-dev', provider: demoProvider() }))
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGH_HOME: home,
    AGH_TELEMETRY_DISABLED: '1',
    LANG: 'en_US.UTF-8',
  }
  const run = async (...args: string[]) => {
    const p = promisify(execFile)(process.execPath, [cli, ...args], {
      env,
      cwd: workspace,
      timeout: 45000,
      maxBuffer: 4000000,
    })
    p.child.stdin?.end()
    return (await p).stdout
  }
  // Register this isolated test profile only on a machine that already has
  // the same managed debug build. Never confirm last-owner removal.
  const unregister = async () => {
    const { stdout } = await promisify(execFile)(
      '/usr/bin/expect',
      [
        '-c',
        String.raw`
set timeout 8
spawn -noecho $env(NODE_BIN) $env(CLI_BIN) computer-use uninstall
expect {
  -glob "*保留共享应用*确认 > " { send -- "uninstall\r" }
  timeout {exit 1}
  eof {exit 2}
}
expect {
  -glob "*已从当前配置移除*" { expect eof }
  timeout {exit 3}
  eof {exit 4}
}
`,
      ],
      {
        env: { ...env, NODE_BIN: process.execPath, CLI_BIN: cli },
        cwd: workspace,
        timeout: 20000,
      },
    )
    expect(stdout).toContain('已从当前配置移除')
  }
  let provider: Awaited<ReturnType<typeof chatProvider>> | undefined
  let registered = false
  let daemonStarted = false
  let client: ReturnType<typeof createClient> | undefined
  try {
    await expect(run('computer-use', 'status', '--json')).rejects.toMatchObject({
      stderr: expect.stringContaining('DENIED'),
    })
    const device = JSON.parse(await run('computer-use', 'install', '--json'))
    registered = true
    expect(device).toMatchObject({ channel: 'debug', ready: !isolated })
    if (report) {
      if (
        device.inputIsolated ||
        device.connection !== 'verified' ||
        !/^\d+\.\d+\.\d+\+debug$/.test(device.helperBuild)
      )
        throw Error('Wrong debug device')
      report.helperBuild = device.helperBuild
    }
    // No server or daemon exists during inference. Only a validated decision crosses
    // into the scripted verifier, which rebinds synthetic aliases to fresh sample IDs.
    const upstream = await chatProvider(report ? await calibrate(report) : undefined)
    provider = upstream
    if (isolated) expect(device.inputIsolated).toBe(true)
    // Use the same single opt-in as Desktop plugin settings, without a second trust command.
    // Activation can fail after the CLI has already started the isolated daemon.
    daemonStarted = true
    await run('plugins', 'add', 'file:./bundled-plugins/computer-use', '--yes')
    const pluginStatus = async () => JSON.parse(await run('package', 'status', '--json')).packages
    expect(await pluginStatus()).toContainEqual(
      expect.objectContaining({
        id: '@agnes/computer-use',
        desired: 'enabled',
        actual: 'running',
        trusted: true,
      }),
    )
    const scope = await resolveDaemonScope({ home, workspace, dataDir: join(home, 'data'), env })
    const discovery = await readDaemonDiscovery(scope)
    if (!discovery) throw new Error('missing daemon')
    client = createClient({
      journal: memoryJournal(),
      auth: { kind: 'local' },
      transport: { kind: 'unix', path: discovery.socketPath },
    })

    await client.workspace.add(workspace)
    await client.config.save({
      providerId: 'deepseek',
      baseUrl: upstream.baseUrl,
      apiKey: randomUUID(),
      model: 'deepseek-flash',
      expectedRevision: (await client.config.get()).revision,
    })
    const session = await client.session.new({ cwd: workspace })

    const approvals: unknown[] = []
    session.onPermissionRequest(async (request) => {
      const { rawInput, ...presentation } = request.toolCall
      approvals.push(presentation)
      if (report) report.sample.approvals = approvals.length
      return {
        verdict:
          upstream.methods.join(',') === 'findApps,getApp,listWindows,getState,setValue' &&
          approvals.length === 1 &&
          upstream.matches(rawInput)
            ? 'allowed-once'
            : 'rejected',
      }
    })
    const sampleRows = async () => {
      const timeline = await session.projectUI(undefined, { surface: 'web' })
      const rows = timeline.nodes.flatMap((node) =>
        node.kind === 'tool' && node.name === 'computer_use' ? [node.computerAction] : [],
      )
      if (report)
        report.sample.writesSent = rows.filter(
          (row) => row?.action === 'setValue' && row.outcome === 'sent',
        ).length
      return rows
    }
    const result = await session
      .prompt('在 AGH Computer Use 测试窗口的新文档中写四行关于月亮的诗')
      .catch(async (error) => {
        const failed = upstream.failure()
        if (!failed) throw error
        const rows = await sampleRows().catch(() => [])
        const failure = sampleFailure(failed.method, failed.index, rows)
        if (report) report.stage = `sample ${failure}`
        throw Error(`Sample refused at ${failure}`)
      })
    expect(result.reason).toBe('completed')

    const rows = await sampleRows()
    if (isolated) {
      expect(upstream.methods).toEqual(['findApps'])
      expect(approvals).toHaveLength(0)
      expect(rows).toMatchObject([
        { action: 'findApps', phase: 'settled', outcome: 'not_sent', errorCode: 'INPUT_ISOLATED' },
      ])
      expect(upstream.isolationExplained()).toBe(true)
    } else {
      expect(rows).toEqual(
        upstream.methods.map((action) =>
          expect.objectContaining({
            action,
            phase: 'settled',
            outcome: action === 'setValue' ? 'sent' : 'confirmed',
          }),
        ),
      )
      expect(upstream.methods).toEqual([
        'findApps',
        'getApp',
        'listWindows',
        'getState',
        'setValue',
        'getState',
      ])
      expect(approvals).toHaveLength(1)
      expect(JSON.stringify(approvals)).not.toContain('月光照在窗前')
      if (report) report.sample.freshNonemptyReadback = true
    }
    if (report) report.stage = 'cleanup'
    await run('package', 'disable', '@agnes/computer-use')
    expect(await pluginStatus()).toContainEqual(
      expect.objectContaining({
        id: '@agnes/computer-use',
        desired: 'installed-disabled',
        actual: 'not-running',
      }),
    )
  } finally {
    try {
      await provider?.close()
      await client?.close()
    } finally {
      try {
        if (daemonStarted) await run('daemon', 'stop')
      } finally {
        if (registered) await unregister()
      }
      rmSync(home, { recursive: true, force: true })
    }
  }
}
