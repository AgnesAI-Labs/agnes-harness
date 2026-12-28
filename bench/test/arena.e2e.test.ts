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

/**
 * Stands in for `agh`: notes what it was started with, and plays a turn that ends with `$EXIT` and the
 * `$END` record. `$LEAK` is a text the model came across, `$SILENT` an endpoint that never answers.
 */
const STUB = `#!${process.execPath}
const fs = require('node:fs')
const { STUB, STATE, AGH_HOME, LEAK, SILENT, WANTED = 'enabled', END, EXIT = '0' } = process.env
const [what] = process.argv.slice(2)
fs.appendFileSync(STUB + '/calls', process.argv.slice(2).join(' ') + '\\n')
fs.writeFileSync(STUB + '/env-' + what, JSON.stringify(process.env))
if (what === 'daemon')
  for (const folder of ['secrets', 'profiles', 'data/audit', 'data/model-requests'])
    fs.mkdirSync(AGH_HOME + '/' + folder, { recursive: true })
if (what === 'api') fs.writeFileSync(STUB + '/account.json', fs.readFileSync(0))
if (what === 'package') console.log('independent-work@1.0.0 desired=' + WANTED + ' actual=running trusted=true')
if (what === '-p') {
  fs.writeFileSync(STUB + '/plugin', fs.readdirSync(AGH_HOME + '/plugins/independent-work').join('\\n'))
  fs.writeFileSync(STUB + '/seen', fs.readdirSync(STATE).join('\\n'))
  let seq = 0
  const row = (ts, type, origin, data) => {
    const event = { lane: 'main', seq: ++seq, ts: '2026-01-01T00:' + ts + 'Z', type, origin, trust: 'trusted', data }
    console.log(JSON.stringify({ schema: 'agnes-cli-event/v1', event }))
  }
  row('00:00', 'request/sent', 'system', {})
  if (!SILENT) {
    row('00:01', 'assistant/message', 'model', { content: [] })
    row('00:02', 'request/sent', 'system', {})
  }
  if (LEAK) {
    row('00:03', 'tool/result', 'tool', { content: [{ type: 'text', text: 'found ' + LEAK + ' here' }] })
    fs.writeFileSync(AGH_HOME + '/data/model-requests/one.json', JSON.stringify(LEAK))
    console.error(LEAK)
  }
  row('10:02', 'turn/end', 'system', JSON.parse(END ?? '{"reason":"completed"}'))
  process.exitCode = Number(EXIT)
}
`

function attempt({ key = KEY, ...env }: Record<string, string>) {
  const root = scratch()
  const [state, logs, bin] = ['state', 'logs', 'bin'].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ]
  for (const folder of [state, bin]) mkdirSync(folder)
  writeFileSync(join(state, 'instruction.txt'), 'Do it.')
  if (key) writeFileSync(join(state, 'key'), key)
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
  const outcome = existsSync(join(logs, 'exit.json'))
    ? JSON.parse(readFileSync(join(logs, 'exit.json'), 'utf8'))
    : undefined
  return { status, stderr, read, evidence, outcome, root, logs, home: join(state, 'home') }
}

// The scripts run in Linux containers and on the machine that starts them; neither is Windows.
const posix = process.platform !== 'win32' // guards-allow-platform: shell scripts for Linux containers.

describe.runIf(posix)('one attempt', () => {
  it('registers the model, installs the interceptor and runs the shipped preset', () => {
    const { status, read, evidence } = attempt({ TIME_LIMIT_S: '900' })
    expect(status).toBe(0)
    const turn = read('calls')
      ?.split('\n')
      .find((line) => line.startsWith('-p'))
    expect(turn).toMatch(
      /^-p --mode stream-json --standalone --keep-background-jobs --allow-bulk-delete --preset minimal --permission full-access --timeout 8[45]\d --prompt-file \S+\/instruction\.txt$/,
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
    expect(read('seen')?.split('\n')).not.toContain('key')
    expect(evidence.length).toBeGreaterThan(3)
    for (const text of evidence) expect(text).not.toContain(KEY)
  })

  // Whoever runs in the container can read the store AGH keeps the key in; what is published must not say it.
  it('takes the key out of everything the attempt leaves, also when the model has read it', () => {
    const { status, evidence, outcome, logs, home } = attempt({ LEAK: KEY })
    expect(status).toBe(0)
    for (const text of evidence) expect(text).not.toContain(KEY)
    expect(readFileSync(join(logs, 'agh-stream.jsonl'), 'utf8')).toContain('found [key removed] here')
    const kept = spawnSync('tar', ['-xzOf', join(logs, 'model-requests.tar.gz')], { encoding: 'utf8' })
    expect(kept.stdout).toContain('[key removed]')
    expect(outcome.keyRemoved).toBe(3)
    expect(existsSync(join(home, 'secrets'))).toBe(false)
  })

  it.each([
    [{ key: '' }, 'no key'],
    [{ OPENAI_BASE_URL: '' }, 'OPENAI_BASE_URL is not set'],
    [{ WANTED: 'disabled' }, 'the interceptor is not active'],
  ])('does not start the turn when something it needs is missing: %j', (env, message) => {
    const { status, stderr, read } = attempt(env as Record<string, string>)
    expect(status).toBe(2)
    expect(stderr).toContain(message)
    expect(read('calls') ?? '').not.toMatch(/^-p/m)
  })

  const limit = { TIME_LIMIT_S: '900' }
  const ended = (reason: string, code?: string) =>
    JSON.stringify({ reason, ...(code ? { error: { code, message: 'why' } } : {}) })
  it.each([
    ['its time limit', { ...limit, EXIT: '124', END: ended('aborted', 'TIMEOUT') }, 0, null],
    ['a stop nobody asked for', { EXIT: '124', END: ended('aborted') }, 124, null],
    ['being refused again and again', { EXIT: '4', END: ended('blocked') }, 0, null],
    ['its number of steps', { EXIT: '5', END: ended('max_steps') }, 0, null],
    ['a fault of AGH', { ...limit, EXIT: '1', END: ended('error', 'INTERNAL') }, 1, null],
    ['the endpoint', { ...limit, EXIT: '1', END: ended('error', 'TRANSPORT') }, 75, 'endpoint'],
    ['a refused key', { ...limit, EXIT: '1', END: ended('error', 'AUTH') }, 75, 'endpoint'],
    ['an endpoint that never answered', { ...limit, EXIT: '124', SILENT: '1' }, 75, 'endpoint'],
  ])('tells a finished attempt from a fault: %s', (_name, env, status, fault) => {
    const run = attempt(env as Record<string, string>)
    expect({ status: run.status, fault: run.outcome.fault }).toEqual({ status, fault })
  })

  it('says how long the last request had been waiting', () => {
    expect(attempt({ ...limit, EXIT: '124' }).outcome).toMatchObject({ replies: 1, unansweredSeconds: 600 })
  })

  it('declares the levels of a model with another name', () => {
    const { read } = attempt({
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

it('survives a request that is given up halfway', async () => {
  const { spawn } = await import('node:child_process')
  const { connect } = await import('node:net')
  const child = spawn(process.execPath, [join(BENCH, 'arena/pin.mjs'), 'http://127.0.0.1:9/v1', 'one'])
  try {
    const url = new URL(
      await new Promise<string>((done) => child.stdout.once('data', (d) => done(String(d)))),
    )
    await new Promise<void>((done) => {
      const socket = connect(Number(url.port), '127.0.0.1', () => {
        socket.write('POST /v1/x HTTP/1.1\r\nhost: a\r\ncontent-length: 100\r\n\r\nhalf')
        setTimeout(() => socket.destroy(), 50)
      })
      socket.on('close', () => setTimeout(done, 100))
    })
    // Port 9 answers nobody, so this is the forwarder's own reply.
    expect((await fetch(new URL('/x', url), { method: 'POST', body: '{}' })).status).toBe(502)
  } finally {
    child.kill()
  }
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

it('names what a person has to look at before the job counts', () => {
  const job = scratch()
  const attempt = (name: string, reward: number, output: string, more = {}, prompt = 'prompt') => {
    mkdirSync(join(job, name, 'verifier'), { recursive: true })
    mkdirSync(join(job, name, 'agent'))
    writeFileSync(join(job, name, 'agent/system-prompt.txt'), prompt)
    writeFileSync(join(job, name, 'verifier/test-stdout.txt'), output)
    const outcome = { reason: 'completed', interceptorLoaded: true, commit: 'aaa', replies: 3, ...more }
    writeFileSync(
      join(job, name, 'result.json'),
      JSON.stringify({
        task_name: 'group/one',
        agent_result: { metadata: { outcome } },
        verifier_result: { rewards: { reward } },
      }),
    )
  }
  attempt('one__a', 0, 'curl: (18) stream was not closed cleanly\ntest.sh: line 18: uvx: command not found\n')
  attempt('one__b', 0, "E  assert 'python: command not found' == 'ok'\n1 failed, 3 passed in 0.2s\n")
  attempt('one__c', 1, '1 passed in 0.2s\n')
  attempt('one__d', 0, 'error: Failed to fetch: https://pypi.org/simple/pytest/\n')
  attempt('one__e', 0, '1 failed in 0.1s\n', { exitCode: 124, reason: 'aborted', unansweredSeconds: 700 })
  attempt('one__f', 1, '1 passed in 0.1s\n', { keyRemoved: 2, commit: 'bbb' }, 'another')
  const { stdout } = spawnSync('python3', [join(BENCH, 'arena/summary.py'), job], { encoding: 'utf8' })
  expect(stdout).toContain('2 of 6 graded attempts passed')
  const note = (name: string) => stdout.split('\n').find((line) => line.startsWith(`  one__${name}:`))
  expect(note('a')).toContain('no test result')
  expect(note('d')).toContain('no test result')
  for (const name of ['b', 'c']) expect(note(name)).toBeUndefined()
  expect(note('e')).toContain('waited 700 s for the model')
  expect(note('f')).toContain('the model read the key')
  expect(stdout).toContain('2 builds')
  expect(stdout).toContain('2 system prompts')
})
