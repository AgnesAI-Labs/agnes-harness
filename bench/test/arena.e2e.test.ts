import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const BENCH = fileURLToPath(new URL('..', import.meta.url))
const KEY = 'synthetic-key-0123456789'
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'agh-arena-'))
  roots.push(root)
  return root
}

/** Stands in for `agh`: notes what it was started with, and ends the turn with `$EXIT`. */
const STUB = `#!/bin/sh
echo "$*" >> "$STUB/calls"
env > "$STUB/env-$1"
case "$1" in
  daemon) mkdir -p "$AGH_HOME/profiles" "$AGH_HOME/data/audit" "$AGH_HOME/data/model-requests" ;;
  api) cat > "$STUB/account.json" ;;
  package) echo "independent-work@1.0.0 desired=\${WANTED:-enabled} actual=running trusted=true" ;;
  -p)
    ls "$AGH_HOME/plugins/independent-work" > "$STUB/plugin"
    echo '{"schema":"agnes-cli-event/v1","event":{"lane":"main","seq":1,"ts":"t","type":"turn/end","origin":"system","trust":"trusted","data":{"reason":"completed"}}}'
    exit "\${EXIT:-0}" ;;
esac
`

function attempt(env: Record<string, string>) {
  const root = scratch()
  const [state, logs, bin] = ['state', 'logs', 'bin'].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ]
  for (const folder of [state, bin]) mkdirSync(folder)
  writeFileSync(join(state, 'instruction.txt'), 'Do it.')
  writeFileSync(join(bin, 'agh'), STUB)
  chmodSync(join(bin, 'agh'), 0o755)
  const { status, stderr } = spawnSync('bash', [join(BENCH, 'arena/attempt.sh')], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      STUB: root,
      STATE: state,
      LOGS: logs,
      BENCH,
      NODE: process.execPath,
      MODEL: 'deepseek-v4.1-flash-1017',
      OPENAI_BASE_URL: 'https://models.example/v1',
      ...env,
    },
  })
  const read = (name: string) => {
    const path = join(root, name)
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }
  const evidence = existsSync(logs)
    ? readdirSync(logs).map((name) => readFileSync(join(logs, name), 'latin1'))
    : []
  return { status, stderr, read, evidence }
}

// The scripts run in Linux containers and on the machine that starts them; neither is Windows.
const posix = process.platform !== 'win32' // guards-allow-platform: shell scripts for Linux containers.

describe.runIf(posix)('one attempt', () => {
  it('registers the model, installs the interceptor and runs the shipped preset', () => {
    const { status, read, evidence } = attempt({ AGH_BENCH_API_KEY: KEY, TIME_LIMIT_S: '900' })
    expect(status).toBe(0)
    const turn = read('calls')
      ?.split('\n')
      .find((line) => line.startsWith('-p'))
    expect(turn).toMatch(
      /^-p --mode stream-json --standalone --keep-background-jobs --preset minimal --permission full-access --timeout 8[45]\d --prompt-file \S+\/instruction\.txt$/,
    )
    expect(read('plugin')?.split('\n')).toEqual(
      expect.arrayContaining(['index.mjs', 'package.json', 'policy.mjs']),
    )
    const account = JSON.parse(read('account.json') ?? '')
    expect(account).toMatchObject({
      providerId: 'openai-compatible',
      baseUrl: 'https://models.example/v1',
      apiKey: KEY,
      models: [{ contextWindow: 1048576, maxTokens: 131072, input: ['text', 'image'] }],
    })
    // Nothing asks for a thinking depth, and no price lets the credit limit end the turn.
    expect(account.models[0]).not.toHaveProperty('defaultSettings')
    expect(account.models[0]).not.toHaveProperty('thinkingEfforts')
    expect(account.models[0]).not.toHaveProperty('cost')
    // The key went to the one request that needs it.
    for (const name of ['env-api', 'env--p', 'env-daemon']) expect(read(name)).not.toContain(KEY)
    expect(evidence.length).toBeGreaterThan(3)
    for (const text of evidence) expect(text).not.toContain(KEY)
  })

  it.each([
    [{}, 'no key'],
    [{ AGH_BENCH_API_KEY: KEY, OPENAI_BASE_URL: '' }, 'OPENAI_BASE_URL is not set'],
    [{ AGH_BENCH_API_KEY: KEY, WANTED: 'disabled' }, 'the interceptor is not active'],
  ])('does not start the turn when something it needs is missing: %j', (env, message) => {
    const { status, stderr, read } = attempt(env as Record<string, string>)
    expect(status).toBe(2)
    expect(stderr).toContain(message)
    expect(read('calls') ?? '').not.toMatch(/^-p/m)
  })

  it('counts a turn its time limit ended as finished, and nothing else', () => {
    const key = { AGH_BENCH_API_KEY: KEY }
    expect(attempt({ ...key, TIME_LIMIT_S: '900', EXIT: '124' }).status).toBe(0)
    expect(attempt({ ...key, EXIT: '124' }).status).toBe(124)
    expect(attempt({ ...key, TIME_LIMIT_S: '900', EXIT: '1' }).status).toBe(1)
  })

  it('declares the levels of a model with another name', () => {
    const { read } = attempt({
      AGH_BENCH_API_KEY: KEY,
      MODEL: 'alias',
      THINKING_LEVELS: 'high,max',
      IMAGE_INPUT: '0',
    })
    expect(JSON.parse(read('account.json') ?? '').models[0]).toMatchObject({
      id: 'alias',
      input: ['text'],
      thinkingEfforts: { high: 'high', max: 'max' },
    })
  })
})

describe.runIf(posix)('the runner', () => {
  const run = (args: string[], env: Record<string, string>) => {
    const root = scratch()
    writeFileSync(join(root, 'harbor'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/args"\n`)
    chmodSync(join(root, 'harbor'), 0o755)
    writeFileSync(join(root, 'build.tar.gz'), '')
    const { status, stderr } = spawnSync('bash', [join(BENCH, 'arena/run.sh'), ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${root}:${process.env.PATH}`,
        ARTIFACT: join(root, 'build.tar.gz'),
        JOBS_DIR: root,
        ...env,
      },
    })
    const path = join(root, 'args')
    return { status, stderr, args: existsSync(path) ? readFileSync(path, 'utf8').split('\n') : undefined }
  }
  const ready = { AGH_BENCH_API_KEY: KEY, OPENAI_BASE_URL: 'https://models.example/v1' }

  it.each(['smoke', 'full', 'resume'])('refuses %s without a key', (mode) => {
    const { status, stderr, args } = run([mode, tmpdir()], { OPENAI_BASE_URL: 'https://models.example/v1' })
    expect(status).toBe(2)
    expect(stderr).toContain('AGH_BENCH_API_KEY is not set; nothing was started')
    expect(args).toBeUndefined()
  })

  it('makes a full round one job on the published dataset, with neither key nor address in it', () => {
    const { args } = run(['full'], ready)
    expect(args?.slice(0, 3)).toEqual(['run', '-d', 'frontier-harness-eval/frontier-harness-eval-lite@1.0.0'])
    expect(args).not.toContain('-i')
    expect(args?.[(args?.indexOf('-k') ?? 0) + 1]).toBe('4')
    expect(args?.join('\n')).not.toMatch(/synthetic-key|models\.example/)
  })

  it('asks nothing, since nobody may be there to answer', () => {
    for (const mode of ['smoke', 'full']) expect(run([mode], ready).args).toContain('-y')
  })

  it('takes a folder of tasks in place of the published dataset', () => {
    const { args } = run(['full'], { ...ready, DATASET: tmpdir() })
    expect(args?.slice(0, 3)).toEqual(['run', '-p', tmpdir()])
    expect(args).not.toContain('-d')
  })

  it('takes five tasks once each for the smoke round', () => {
    const { args } = run(['smoke', '--quiet'], { ...ready, OPENROUTER_PROVIDER: 'one' })
    expect(args?.filter((arg) => arg === '-i')).toHaveLength(5)
    expect(args?.[(args?.indexOf('-k') ?? 0) + 1]).toBe('1')
    expect(args).toEqual(expect.arrayContaining(['openrouter_provider=one', '--quiet']))
  })
})

it('pins every request to the named provider and passes the rest through', async () => {
  const seen: { url?: string; authorization?: string; body: string }[] = []
  const upstream = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request.setEncoding('utf8')) body += chunk
    seen.push({ url: request.url, authorization: request.headers.authorization, body })
    response.writeHead(429, { 'retry-after': '3' }).end('busy')
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  const { spawn } = await import('node:child_process')
  const address = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/api/v1`
  const pin = spawn(process.execPath, [join(BENCH, 'arena/pin.mjs'), address, 'a,b'])
  try {
    const url = await new Promise<string>((done) =>
      pin.stdout.once('data', (text) => done(String(text).trim())),
    )
    const send = { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: '{"model":"m"}' }
    const reply = await fetch(`${url}/chat/completions`, send)
    expect([reply.status, reply.headers.get('retry-after'), await reply.text()]).toEqual([429, '3', 'busy'])
    await (await fetch(`${url}/models`)).text()
    expect(seen.map(({ url }) => url)).toEqual(['/api/v1/chat/completions', '/api/v1/models'])
    expect(seen[0]?.authorization).toBe(`Bearer ${KEY}`)
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({
      model: 'm',
      provider: { only: ['a', 'b'], allow_fallbacks: false },
    })
    expect(seen[1]?.body).toBe('')
  } finally {
    pin.kill()
    upstream.close()
    upstream.closeAllConnections()
  }
})

it('tells an attempt whose grader could not start from one the model failed', () => {
  const job = scratch()
  const attempt = (name: string, reward: number, output: string) => {
    mkdirSync(join(job, name, 'verifier'), { recursive: true })
    mkdirSync(join(job, name, 'agent'))
    writeFileSync(join(job, name, 'agent/system-prompt.txt'), 'prompt')
    writeFileSync(join(job, name, 'verifier/test-stdout.txt'), output)
    writeFileSync(
      join(job, name, 'result.json'),
      JSON.stringify({
        task_name: 'group/one',
        agent_result: { metadata: { outcome: { reason: 'completed', interceptorLoaded: true } } },
        verifier_result: { rewards: { reward } },
      }),
    )
  }
  attempt('one__a', 0, 'failed to download uv\ntest.sh: line 18: uvx: command not found\n')
  attempt('one__b', 0, '1 failed in 0.2s\n')
  attempt('one__c', 1, '1 passed in 0.2s\n')
  const { stdout } = spawnSync('python3', [join(BENCH, 'arena/summary.py'), job], { encoding: 'utf8' })
  expect(stdout).toContain('1 of 3 graded attempts passed')
  expect(stdout.match(/grader could not start/g)).toHaveLength(1)
  expect(stdout).toMatch(/one__a: .*grader could not start/)
})
