import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildQaSuccessCardPayload,
  computeFeishuSignature,
  escapeLarkMd,
  sendQaFeishuNotification,
  validateWebhookUrl,
} from '../scripts/notify-qa-feishu.mjs'
import { CANONICAL_PLATFORM_ASSETS } from '../scripts/release-manifest.mjs'

const execFileAsync = promisify(execFile)
const scriptPath = fileURLToPath(new URL('../scripts/notify-qa-feishu.mjs', import.meta.url))
const workflowPath = fileURLToPath(new URL('../../../.github/workflows/release-desktop.yml', import.meta.url))
const activeServers: Array<ReturnType<typeof createServer>> = []

const BASE_COMMIT = '1234567890abcdef1234567890abcdef12345678'
const BASE_INPUT = {
  webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook-token',
  webhookSecret: '',
  qaRepo: 'example-org/private-qa-builds',
  qaTag: 'qa-v0.1.2-12345678',
  version: '0.1.2',
  commit: BASE_COMMIT,
  sourceRef: 'release/v0.1.2',
  macosSigningMode: 'release',
  triggerActor: 'release-bot',
  runId: '987654321',
  runNumber: '42',
  runUrl: 'https://github.com/AgnesAI-Labs/agnes-harness/actions/runs/987654321',
}

interface RecordedRequest {
  method: string | undefined
  url: string | undefined
  body: Record<string, unknown>
}

interface WorkflowStep {
  name: string
  ifExpr: string
  continueOnError: string
  envKeys: string[]
  envBlock: string
  runBlock: string
}

function parseWorkflowStep(lines: string[]): WorkflowStep {
  let name = ''
  let ifExpr = ''
  let continueOnError = ''
  const envKeys: string[] = []
  const envLines: string[] = []
  const runLines: string[] = []
  let activeBlock: 'none' | 'env' | 'run' = 'none'

  for (const line of lines) {
    const firstLineField = /^ {6}- ([a-z-]+):\s*(.*)$/u.exec(line)
    if (firstLineField) {
      activeBlock = 'none'
      const [, key, value] = firstLineField
      if (key === 'name') name = value.trim()
      else if (key === 'if') ifExpr = value.trim()
      else if (key === 'continue-on-error') continueOnError = value.trim()
      else if (key === 'run') {
        activeBlock = 'run'
        if (value.trim()) runLines.push(value.trim())
      }
      continue
    }

    const field = /^ {8}([a-z-]+):\s*(.*)$/u.exec(line)
    if (field) {
      const [, key, value] = field
      activeBlock = 'none'
      if (key === 'name') name = value.trim()
      else if (key === 'if') ifExpr = value.trim()
      else if (key === 'continue-on-error') continueOnError = value.trim()
      else if (key === 'env') activeBlock = 'env'
      else if (key === 'run') {
        activeBlock = 'run'
        if (value.trim() && value.trim() !== '|') runLines.push(value.trim())
      }
      continue
    }

    if (activeBlock === 'env' && line.startsWith('          ')) {
      envLines.push(line)
      const envMatch = /^ {10}([A-Z0-9_]+):/u.exec(line)
      if (envMatch) envKeys.push(envMatch[1])
    } else if (activeBlock === 'run' && line.startsWith('          ')) {
      runLines.push(line.trim())
    }
  }

  return {
    name,
    ifExpr,
    continueOnError,
    envKeys,
    envBlock: envLines.join('\n'),
    runBlock: runLines.join('\n'),
  }
}

function parseWorkflowJobs(source: string): Map<string, WorkflowStep[]> {
  const jobs = new Map<string, WorkflowStep[]>()
  const lines = source.split(/\r?\n/u)
  let inJobs = false
  let currentJob = ''
  let inSteps = false
  let currentStepLines: string[] = []

  const flushStep = () => {
    if (!currentJob || currentStepLines.length === 0) return
    const list = jobs.get(currentJob)
    if (list) list.push(parseWorkflowStep(currentStepLines))
    currentStepLines = []
  }

  for (const line of lines) {
    if (/^jobs:\s*$/u.test(line)) {
      inJobs = true
      continue
    }
    if (!inJobs) continue
    if (/^\S/u.test(line)) break

    const jobMatch = /^ {2}([a-z0-9_-]+):\s*$/u.exec(line)
    if (jobMatch) {
      flushStep()
      currentJob = jobMatch[1]
      inSteps = false
      jobs.set(currentJob, [])
      continue
    }
    if (!currentJob) continue

    if (/^ {4}steps:\s*$/u.test(line)) {
      inSteps = true
      continue
    }
    if (inSteps && /^ {4}[a-z-]+:/u.test(line)) {
      flushStep()
      inSteps = false
      continue
    }
    if (!inSteps) continue

    if (line.startsWith('      - ')) {
      flushStep()
      currentStepLines = [line]
    } else if (currentStepLines.length > 0) {
      currentStepLines.push(line)
    }
  }

  flushStep()
  return jobs
}

async function startMockFeishuServer(
  handler: (attempt: number, body: Record<string, unknown>) => { status: number; body: unknown },
): Promise<{ url: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      requests.push({ method: req.method, url: req.url, body: parsed })
      const reply = handler(requests.length, parsed)
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply.body))
    })
  })
  activeServers.push(server)
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP address for loopback server.')
  }
  return {
    url: `http://127.0.0.1:${address.port}/open-apis/bot/v2/hook/loopback-hook`,
    requests,
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()
    if (!server) continue
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  }
})

describe('desktop QA Feishu notification', () => {
  it('computes HMAC-SHA256 signatures matching Feishu custom bot specification', () => {
    const signingKey = 'test-hmac-key-01'
    const nowMs = 1_760_000_123_987
    const expectedTimestamp = '1760000123'
    const expectedSign = createHmac('sha256', Buffer.from(`${expectedTimestamp}\n${signingKey}`, 'utf8'))
      .update('')
      .digest('base64')

    expect(computeFeishuSignature(signingKey, expectedTimestamp)).toBe(expectedSign)

    const signedPayload = buildQaSuccessCardPayload({ ...BASE_INPUT, webhookSecret: signingKey }, { nowMs })
    expect(signedPayload.timestamp).toBe(expectedTimestamp)
    expect(typeof signedPayload.timestamp).toBe('string')
    expect(signedPayload.sign).toBe(expectedSign)

    const unsignedPayload = buildQaSuccessCardPayload({ ...BASE_INPUT, webhookSecret: '' }, { nowMs })
    expect('timestamp' in unsignedPayload).toBe(false)
    expect('sign' in unsignedPayload).toBe(false)
  })

  it('builds a green interactive card with plain-text actor and canonical platform asset links', () => {
    const payload = buildQaSuccessCardPayload(BASE_INPUT, { nowMs: 1_760_000_000_000 })

    expect(payload.msg_type).toBe('interactive')
    expect(payload.card.header.template).toBe('green')
    expect(payload.card.header.title.content).toBe('AGH QA 打包成功 · v0.1.2 (12345678)')

    const [divElement, hrElement, actionElement] = payload.card.elements
    expect(divElement.tag).toBe('div')
    expect(divElement.text.tag).toBe('lark_md')
    expect(divElement.text.content).toContain('**QA Tag** `qa-v0.1.2-12345678`')
    expect(divElement.text.content).toContain('**版本** 0.1.2 · **分支** release/v0.1.2')
    expect(divElement.text.content).toContain('**提交** `12345678` · **签名** release')
    expect(divElement.text.content).toContain('**触发人** release-bot')
    expect(divElement.text.content).not.toContain('<at')
    expect(divElement.text.content).toContain(`**流水线** [Release Desktop #42](${BASE_INPUT.runUrl})`)
    expect(hrElement.tag).toBe('hr')
    expect(actionElement.tag).toBe('action')

    const actions = actionElement.actions
    expect(actions).toHaveLength(CANONICAL_PLATFORM_ASSETS.length + 1)

    const expectedAssetUrls = CANONICAL_PLATFORM_ASSETS.map(
      (asset) =>
        `https://github.com/${BASE_INPUT.qaRepo}/releases/download/${BASE_INPUT.qaTag}/${asset.filename}`,
    )
    expect(actions.slice(0, 3).map((button: { url: string }) => button.url)).toEqual(expectedAssetUrls)
    expect(actions.map((button: { text: { content: string } }) => button.text.content)).toEqual([
      'macOS (Apple Silicon)',
      'macOS (Intel)',
      'Windows (x64)',
      '查看 QA Release',
    ])
    expect(actions[3].url).toBe(`https://github.com/${BASE_INPUT.qaRepo}/releases/tag/${BASE_INPUT.qaTag}`)

    const fallbackRunLabelPayload = buildQaSuccessCardPayload({ ...BASE_INPUT, runNumber: '' })
    expect(fallbackRunLabelPayload.card.elements[0].text.content).toContain(
      `[Release Desktop #${BASE_INPUT.runId}](${BASE_INPUT.runUrl})`,
    )
  })

  it('validates webhook URLs strictly and only permits loopback when explicitly enabled', () => {
    expect(validateWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc-123').href).toBe(
      'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123',
    )
    expect(validateWebhookUrl('https://open.larksuite.com/open-apis/bot/v2/hook/def-456').href).toBe(
      'https://open.larksuite.com/open-apis/bot/v2/hook/def-456',
    )

    const rejected = [
      'http://open.feishu.cn/open-apis/bot/v2/hook/secret-token-1',
      'https://evil.example.com/open-apis/bot/v2/hook/secret-token-2',
      'https://open.feishu.cn/open-apis/other/path/secret-token-3',
      'https://open.feishu.cn/open-apis/bot/v2/hook/',
      'https://user:pass@open.feishu.cn/open-apis/bot/v2/hook/secret-token-4',
      'https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-6?foo=bar',
      'https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-7?',
      'https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-8#',
      'https://open.feishu.cn/open-apis/bot/v2/hook/%2e%2e%2fsecret-token-9',
      'https://open.feishu.cn/open-apis/bot/v2/hook/secret%2ftoken-10',
      'http://127.0.0.1:41234/open-apis/bot/v2/hook/secret-token-5',
    ]
    for (const candidate of rejected) {
      let caught: Error | undefined
      try {
        validateWebhookUrl(candidate)
      } catch (error) {
        caught = error as Error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught?.message).not.toContain('secret-token')
      expect(caught?.message).not.toContain(candidate)
    }

    expect(
      validateWebhookUrl('http://127.0.0.1:41234/open-apis/bot/v2/hook/local', { allowLoopback: true }).href,
    ).toBe('http://127.0.0.1:41234/open-apis/bot/v2/hook/local')
  })

  it('escapes lark_md syntax in sourceRef and triggerActor and validates run fields strictly', () => {
    expect(escapeLarkMd('release/v0.1.2')).toBe('release/v0.1.2')
    expect(escapeLarkMd('release-bot')).toBe('release-bot')
    expect(escapeLarkMd('fix/release_0_1_2')).toBe('fix/release\\_0\\_1\\_2')

    const payload = buildQaSuccessCardPayload({
      ...BASE_INPUT,
      sourceRef: 'fix/release_0_1_2',
      triggerActor: '<at id=all></at>[click](https://evil.example)',
    })
    const content = payload.card.elements[0].text.content
    expect(content).toContain('**分支** fix/release\\_0\\_1\\_2')
    expect(content).toContain('**触发人** &lt;at id=all&gt;&lt;/at&gt;\\[click\\]\\(https://evil.example\\)')
    expect(content).not.toContain('<at id=all>')
    expect(content).not.toContain('[click](https://evil.example)')

    expect(() => buildQaSuccessCardPayload({ ...BASE_INPUT, runId: 'abc123' })).toThrow(/runId/u)
    expect(() => buildQaSuccessCardPayload({ ...BASE_INPUT, runNumber: '42x' })).toThrow(/runNumber/u)
    expect(() =>
      buildQaSuccessCardPayload({
        ...BASE_INPUT,
        runUrl: 'https://github.com/AgnesAI-Labs/agnes-harness/actions/runs/123)injected',
      }),
    ).toThrow(/runUrl/u)
  })

  it('skips cleanly with zero HTTP requests when webhookUrl is empty or whitespace', async () => {
    const server = await startMockFeishuServer(() => ({ status: 200, body: { code: 0, msg: 'success' } }))

    const result = await sendQaFeishuNotification(
      { ...BASE_INPUT, webhookUrl: '   ' },
      { allowLoopback: true },
    )

    expect(result).toEqual({
      status: 'skipped',
      qaTag: BASE_INPUT.qaTag,
      signed: false,
    })
    expect(server.requests).toHaveLength(0)
  })

  it('sends a signed interactive card to a loopback endpoint and verifies signature on receipt', async () => {
    const signingKey = 'test-hmac-key-02'
    const server = await startMockFeishuServer(() => ({ status: 200, body: { code: 0, msg: 'success' } }))

    const result = await sendQaFeishuNotification(
      {
        ...BASE_INPUT,
        webhookUrl: server.url,
        webhookSecret: signingKey,
      },
      { allowLoopback: true, nowMs: 1_760_000_555_000 },
    )

    expect(result).toEqual({
      status: 'sent',
      qaTag: BASE_INPUT.qaTag,
      signed: true,
    })
    expect(server.requests).toHaveLength(1)
    const received = server.requests[0].body
    expect(received.msg_type).toBe('interactive')
    expect(received.timestamp).toBe('1760000555')
    const expectedSign = createHmac('sha256', Buffer.from(`1760000555\n${signingKey}`, 'utf8'))
      .update('')
      .digest('base64')
    expect(received.sign).toBe(expectedSign)
  })

  it('retries once on HTTP 500 and succeeds when the retry returns 200', async () => {
    const server = await startMockFeishuServer((attempt) => {
      if (attempt === 1) {
        return { status: 500, body: { error: 'temporary upstream error' } }
      }
      return { status: 200, body: { StatusCode: 0, StatusMessage: 'success' } }
    })

    const result = await sendQaFeishuNotification(
      { ...BASE_INPUT, webhookUrl: server.url },
      { allowLoopback: true, retryDelayMs: 10 },
    )

    expect(result).toEqual({
      status: 'sent',
      qaTag: BASE_INPUT.qaTag,
      signed: false,
    })
    expect(server.requests).toHaveLength(2)
  })

  it('fails without retrying on HTTP 400 and retries once on HTTP 429', async () => {
    const badRequestServer = await startMockFeishuServer(() => ({
      status: 400,
      body: { error: 'bad request' },
    }))
    await expect(
      sendQaFeishuNotification(
        { ...BASE_INPUT, webhookUrl: badRequestServer.url },
        { allowLoopback: true, retryDelayMs: 10 },
      ),
    ).rejects.toThrow(/HTTP 400/u)
    expect(badRequestServer.requests).toHaveLength(1)

    const rateLimitedServer = await startMockFeishuServer((attempt) => {
      if (attempt === 1) {
        return { status: 429, body: { error: 'rate limited' } }
      }
      return { status: 200, body: { code: 0, msg: 'success' } }
    })
    const result = await sendQaFeishuNotification(
      { ...BASE_INPUT, webhookUrl: rateLimitedServer.url },
      { allowLoopback: true, retryDelayMs: 10 },
    )
    expect(result).toEqual({
      status: 'sent',
      qaTag: BASE_INPUT.qaTag,
      signed: false,
    })
    expect(rateLimitedServer.requests).toHaveLength(2)
  })

  it('retries once on mid-stream body read errors for HTTP 200 and enforces redirect error mode', async () => {
    const observedRedirects: Array<RequestRedirect | undefined> = []
    let calls = 0
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      calls += 1
      observedRedirects.push(init?.redirect)
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          text: () => Promise.reject(new Error('socket reset mid-stream')),
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ code: 0, msg: 'success' })),
      } as unknown as Response
    }

    const result = await sendQaFeishuNotification(BASE_INPUT, {
      retryDelayMs: 10,
      fetchImpl: fetchImpl as typeof fetch,
    })

    expect(calls).toBe(2)
    expect(observedRedirects).toEqual(['error', 'error'])
    expect(result).toEqual({
      status: 'sent',
      qaTag: BASE_INPUT.qaTag,
      signed: false,
    })
  })

  it('fails without retrying on Feishu business errors and redacts full URL, bare hookId, secret, and qaRepo', async () => {
    const signingKey = 'test-hmac-key-03-sensitive'
    const bareHookId = 'loopback-hook'
    let webhookUrl = ''
    const server = await startMockFeishuServer(() => ({
      status: 200,
      body: {
        code: 19001,
        msg: `invalid hook ${bareHookId} url=${webhookUrl} key=${signingKey} repo=${BASE_INPUT.qaRepo}`,
      },
    }))
    webhookUrl = server.url

    let thrown: Error | undefined
    try {
      await sendQaFeishuNotification(
        {
          ...BASE_INPUT,
          webhookUrl,
          webhookSecret: signingKey,
        },
        { allowLoopback: true, retryDelayMs: 10 },
      )
    } catch (error) {
      thrown = error as Error
    }

    expect(server.requests).toHaveLength(1)
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown?.message).toContain('19001')
    expect(thrown?.message).toContain('[REDACTED]')
    expect(thrown?.message).not.toContain(bareHookId)
    expect(thrown?.message).not.toContain(webhookUrl)
    expect(thrown?.message).not.toContain(signingKey)
    expect(thrown?.message).not.toContain(BASE_INPUT.qaRepo)
  })

  it('supports direct CLI execution for skip, signed send, and redacted error stderr', async () => {
    const baseEnv = {
      ...process.env,
      AGH_QA_FEISHU_WEBHOOK_URL: '',
      AGH_QA_FEISHU_WEBHOOK_SECRET: '',
      QA_REPO: BASE_INPUT.qaRepo,
      QA_TAG: BASE_INPUT.qaTag,
      VERSION: BASE_INPUT.version,
      COMMIT: BASE_INPUT.commit,
      SOURCE_REF: BASE_INPUT.sourceRef,
      MACOS_SIGNING_MODE: BASE_INPUT.macosSigningMode,
      TRIGGER_ACTOR: BASE_INPUT.triggerActor,
      RUN_ID: BASE_INPUT.runId,
      RUN_NUMBER: BASE_INPUT.runNumber,
      RUN_URL: BASE_INPUT.runUrl,
    }

    const skipped = await execFileAsync(process.execPath, [scriptPath], { env: baseEnv })
    expect(skipped.stdout).toContain('Skipped Feishu QA notification')
    expect(skipped.stderr).toBe('')
    expect(skipped.stdout).not.toContain(BASE_INPUT.qaRepo)

    const signingKey = 'test-hmac-key-04-cli'
    const server = await startMockFeishuServer(() => ({ status: 200, body: { code: 0, msg: 'success' } }))
    const sent = await execFileAsync(process.execPath, [scriptPath, '--allow-loopback'], {
      env: {
        ...baseEnv,
        AGH_QA_FEISHU_WEBHOOK_URL: server.url,
        AGH_QA_FEISHU_WEBHOOK_SECRET: signingKey,
      },
    })

    expect(server.requests).toHaveLength(1)
    expect(sent.stdout).toContain(BASE_INPUT.qaTag)
    expect(sent.stdout).toContain('signed=true')
    expect(sent.stderr).toBe('')
    for (const leaked of [server.url, signingKey, BASE_INPUT.qaRepo]) {
      expect(sent.stdout).not.toContain(leaked)
      expect(sent.stderr).not.toContain(leaked)
    }

    const failingKey = 'test-hmac-key-05-cli-fail'
    const bareHookId = 'loopback-hook'
    let failingUrl = ''
    const failingServer = await startMockFeishuServer(() => ({
      status: 200,
      body: {
        code: 19001,
        msg: `invalid hook ${bareHookId} url=${failingUrl} key=${failingKey} repo=${BASE_INPUT.qaRepo}`,
      },
    }))
    failingUrl = failingServer.url

    let cliError: (Error & { code?: number; stdout?: string; stderr?: string }) | undefined
    try {
      await execFileAsync(process.execPath, [scriptPath, '--allow-loopback'], {
        env: {
          ...baseEnv,
          AGH_QA_FEISHU_WEBHOOK_URL: failingUrl,
          AGH_QA_FEISHU_WEBHOOK_SECRET: failingKey,
        },
      })
    } catch (error) {
      cliError = error as Error & { code?: number; stdout?: string; stderr?: string }
    }

    expect(cliError?.code).toBe(1)
    expect(cliError?.stderr).toContain('19001')
    expect(cliError?.stderr).toContain('[REDACTED]')
    for (const leaked of [failingUrl, bareHookId, failingKey, BASE_INPUT.qaRepo]) {
      expect(cliError?.stderr).not.toContain(leaked)
      expect(cliError?.stdout ?? '').not.toContain(leaked)
    }
  })

  it('wires QA Feishu notification only in publish-manifest after private QA publish without release tokens', () => {
    const jobs = parseWorkflowJobs(readFileSync(workflowPath, 'utf8'))
    const notifyStepName = 'Notify Feishu group for QA release'
    const publishStepName = 'Upload update manifest and publish private QA Release'

    const jobsWithNotify = [...jobs.entries()]
      .filter(([, steps]) => steps.some((step) => step.name === notifyStepName))
      .map(([jobName]) => jobName)
    expect(jobsWithNotify).toEqual(['publish-manifest'])

    const publishSteps = jobs.get('publish-manifest') ?? []
    const notifyMatches = publishSteps.filter((step) => step.name === notifyStepName)
    expect(notifyMatches).toHaveLength(1)

    const publishIndex = publishSteps.findIndex((step) => step.name === publishStepName)
    const notifyIndex = publishSteps.findIndex((step) => step.name === notifyStepName)
    expect(publishIndex).toBeGreaterThanOrEqual(0)
    expect(notifyIndex).toBeGreaterThan(publishIndex)

    const publishStep = publishSteps[publishIndex]
    expect(publishStep.runBlock).toContain('--draft=false')
    expect(publishStep.runBlock).toContain('--prerelease')

    const notifyStep = publishSteps[notifyIndex]
    expect(notifyStep.ifExpr).toBe("needs.preflight.outputs.mode == 'qa'")
    expect(notifyStep.continueOnError).toBe('true')
    for (const forbidden of [
      'GH_TOKEN',
      'AGH_QA_RELEASE_TOKEN',
      'AGH_DESKTOP_UPDATE_SIGNING_KEY',
      'github.token',
    ]) {
      expect(notifyStep.envKeys).not.toContain(forbidden)
      expect(notifyStep.envBlock).not.toContain(forbidden)
    }
  })
})
