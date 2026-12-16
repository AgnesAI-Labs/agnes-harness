// The broker's restricted-launch protocol on any OS. The broker runs as a real child process; a
// module hook replaces its native module with a recording fake, so no process is created.
import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

const broker = fileURLToPath(new URL('../runtime/process-broker.mjs', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'agnes-broker-'))
const nativeFile = join(scratch, 'native.cjs')
const hooksFile = join(scratch, 'hooks.mjs')
writeFileSync(
  hooksFile,
  `import { registerHooks } from 'node:module'
const target = ${JSON.stringify(pathToFileURL(nativeFile).href)}
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === '@agnes/system-node/native'
      ? { url: target, format: 'commonjs', shortCircuit: true }
      : next(specifier, context),
})
`,
)
writeFileSync(
  nativeFile,
  `const { appendFileSync } = require('node:fs')
const log = (entry) => appendFileSync(process.env.AGNES_FAKE_LOG, JSON.stringify(entry) + '\\n')
const mode = process.env.AGNES_FAKE_MODE
const fault = (code, win32Code) => Object.assign(new Error('private native detail'), { code, win32Code, path: 'private' })
const native = {
  abiVersion: 1,
  spawnInherited() {
    log({ call: 'spawnInherited' })
    throw fault('E_FAKE_DIRECT')
  },
}
if (mode === 'test-build') native.testFaults = true
if (mode !== 'missing')
  for (const call of ['spawnRestricted', 'spawnSuspended', 'spawnSuspendedPty', 'spawnRestrictedPty']) native[call] = (...args) => {
    log({ call, args })
    if (mode === 'throws') throw fault('EACCES')
    if (mode === 'throws-win32') throw fault('EACCES', 5)
    if (mode === 'throws-invalid-win32') throw fault('EACCES', '5')
    let resumed = false
    let polls = 0
    let deliver
    let done = false
    const terminal = call.endsWith('Pty')
    return {
      pid: 77,
      startTime: '888',
      resume() {
        log({ call: 'resume' })
        if (mode === 'resume-throws') throw fault('EIO', 6)
        resumed = true
      },
      readPty: () => done ? null : new Promise(resolve => { deliver = resolve }),
      writePty(bytes) { log({ text: bytes.toString() }); done = true },
      resizePty(columns, rows) { log({ columns, rows }) },
      closePty() { deliver(Buffer.from('最后的输出')) },
      exitCode: () => (resumed && (terminal ? done : ++polls > 2) ? 7 : null),
      close: () => log({ call: 'close', resumed }),
    }
  }
module.exports = native
`,
)
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

type Message = Record<string, unknown>
const live: ChildProcess[] = []
afterEach(() => {
  for (const child of live.splice(0)) if (child.exitCode === null) child.kill()
})

let runs = 0
function start(mode: string) {
  const log = join(scratch, `log-${++runs}.jsonl`)
  const child = fork(broker, [], {
    execArgv: ['--import', pathToFileURL(hooksFile).href],
    env: { PATH: process.env.PATH ?? '', AGNES_FAKE_LOG: log, AGNES_FAKE_MODE: mode },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  live.push(child)
  const messages: Message[] = []
  const waiters: Array<() => void> = []
  child.on('message', (message) => {
    messages.push(message as Message)
    for (const wake of waiters.splice(0)) wake()
  })
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>
  const next = async (): Promise<Message> => {
    while (messages.length === 0) await new Promise<void>((resolve) => waiters.push(resolve))
    return messages.shift() as Message
  }
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Message)
      : []
  return { child, next, exited, calls, messages }
}

const payload = () => ({
  type: 'run-restricted',
  application: 'C:\\tools\\tool.exe',
  commandLine: '"C:\\tools\\tool.exe" "中文 参数"',
  cwd: 'C:\\work',
  environment: 'A=1\0B=2\0\0',
  writeSids: ['S-1-4-1-2', 'S-1-4-3-4'],
  isolationSid: 'S-1-4-5-6-7-8',
  readOnly: false,
})

describe('process broker restricted launch', () => {
  it.each(['run-pty', 'run-restricted-pty'])(
    'transfers %s input, resize and final output before exit',
    async (type) => {
      const run = start('ok')
      expect(await run.next()).toMatchObject({ type: 'ready', ptyVersion: 1 })
      const stdout: Buffer[] = []
      if (!run.child.stdout || !run.child.stdin) throw new Error('Missing broker streams')
      run.child.stdout.on('data', (chunk) => stdout.push(chunk))
      const closed = once(run.child, 'close')
      run.child.send({ ...payload(), type, columns: 100, rows: 30 })
      expect(await run.next()).toMatchObject({ type: 'created', pid: 77 })
      expect(run.calls()[0]?.call).toBe(type === 'run-pty' ? 'spawnSuspendedPty' : 'spawnRestrictedPty')
      run.child.send({ type: 'resume' })
      expect(await run.next()).toEqual({ type: 'started', pid: 77 })
      run.child.send({ type: 'resize', id: 4, columns: 120, rows: 40 })
      expect(await run.next()).toEqual({ type: 'resized', id: 4 })
      run.child.stdin.write('你好')
      expect(await run.next()).toEqual({ type: 'target-exited' })
      expect(await run.next()).toEqual({ type: 'exit', code: 7, signal: null })
      await closed
      expect(Buffer.concat(stdout).toString()).toBe('最后的输出')
      expect(run.calls()).toContainEqual({ columns: 120, rows: 40 })
      expect(run.calls()).toContainEqual({ text: '你好' })
    },
  )

  it('refuses an older binding instead of starting a plain pipe target', async () => {
    const run = start('missing')
    expect(await run.next()).toMatchObject({ ptyVersion: 1 })
    run.child.send({ ...payload(), type: 'run-pty', columns: 80, rows: 24 })
    expect(await run.next()).toMatchObject({ type: 'error', code: 'E_SYSTEM_NATIVE_UNAVAILABLE' })
    expect(run.calls()).toEqual([])
  })

  it('creates the target suspended and resumes it only when told to', async () => {
    const run = start('ok')
    expect(await run.next()).toEqual({ type: 'ready', version: 1, ptyVersion: 1 })
    run.child.send(payload())
    expect(await run.next()).toEqual({ type: 'created', pid: 77, start: '888' })
    const sent = payload()
    expect(run.calls()).toEqual([
      {
        call: 'spawnRestricted',
        args: [
          sent.application,
          sent.commandLine,
          sent.cwd,
          sent.environment,
          sent.writeSids,
          sent.readOnly,
          sent.isolationSid,
        ],
      },
    ])
    run.child.send({ type: 'resume' })
    expect(await run.next()).toEqual({ type: 'started', pid: 77 })
    expect(await run.next()).toEqual({ type: 'exit', code: 7, signal: null })
    expect((await run.exited)[0]).toBe(0)
    expect(run.calls().map(({ call }) => call)).toEqual(['spawnRestricted', 'resume', 'close'])
  })

  it.each([
    ['a missing restricted launch', 'missing', 'E_SYSTEM_NATIVE_UNAVAILABLE', undefined],
    ['a test build of the native artifact', 'test-build', 'E_SYSTEM_NATIVE_UNAVAILABLE', undefined],
    ['a refused launch', 'throws', 'EACCES', undefined],
    ['a refused launch with a Win32 number', 'throws-win32', 'EACCES', 5],
    ['a refused launch with an invalid Win32 field', 'throws-invalid-win32', 'EACCES', undefined],
  ])('reports %s without any other launch', async (_name, mode, code, win32Code) => {
    const run = start(mode)
    await run.next()
    run.child.send(payload())
    expect(await run.next()).toEqual({
      type: 'error',
      code,
      ...(win32Code === undefined ? {} : { win32Code }),
    })
    expect((await run.exited)[0]).toBe(1)
    expect(run.calls().filter(({ call }) => call !== 'spawnRestricted')).toEqual([])
  })

  it('refuses a test build of the native artifact for a direct launch too', async () => {
    const run = start('test-build')
    await run.next()
    run.child.send({ ...payload(), type: 'run' })
    expect(await run.next()).toEqual({ type: 'error', code: 'E_SYSTEM_NATIVE_UNAVAILABLE' })
    expect(run.calls()).toEqual([])
  })

  it.each(['ok', 'missing', 'throws'])(
    'uses the same owned handshake for an ordinary launch: %s',
    async (mode) => {
      const run = start(mode)
      await run.next()
      run.child.send({ ...payload(), type: 'run' })
      if (mode !== 'ok') {
        expect(await run.next()).toEqual({
          type: 'error',
          code: mode === 'missing' ? 'E_SYSTEM_NATIVE_UNAVAILABLE' : 'EACCES',
        })
        expect((await run.exited)[0]).toBe(1)
        return
      }
      expect(await run.next()).toEqual({ type: 'created', pid: 77, start: '888' })
      expect(run.calls()[0]).toMatchObject({
        call: 'spawnSuspended',
        args: [payload().application, payload().commandLine, payload().cwd, payload().environment],
      })
      run.child.send({ type: 'resume' })
      expect(await run.next()).toEqual({ type: 'started', pid: 77 })
      expect(await run.next()).toEqual({ type: 'exit', code: 7, signal: null })
      expect((await run.exited)[0]).toBe(0)
      expect(run.calls().map(({ call }) => call)).toEqual(['spawnSuspended', 'resume', 'close'])
    },
  )

  it.each([
    ['invalid terminal dimensions', { type: 'run-pty', columns: 0, rows: 30 }],
    ['no application', { application: '' }],
    ['a NUL in the command line', { commandLine: 'a\0b' }],
    ['no working directory', { cwd: undefined }],
    ['a non-string environment', { environment: ['A=1'] }],
    ['three write SIDs', { writeSids: ['S-1-4-1', 'S-1-4-2', 'S-1-4-3'] }],
    ['a non-string write SID', { writeSids: [1] }],
    ['a non-boolean mode', { readOnly: 'yes' }],
    ['no isolation SID', { isolationSid: undefined }],
    ['an empty isolation SID', { isolationSid: '' }],
  ])('exits without launching on %s', async (_name, change) => {
    const run = start('ok')
    await run.next()
    run.child.send({ ...payload(), ...change })
    expect((await run.exited)[0]).toBe(1)
    expect(run.messages).toEqual([])
    expect(run.calls()).toEqual([])
  })

  it('discards the suspended target on anything but resume', async () => {
    const run = start('ok')
    await run.next()
    run.child.send(payload())
    await run.next()
    run.child.send({ type: 'run-restricted' })
    expect((await run.exited)[0]).toBe(1)
    expect(run.messages).toEqual([])
    expect(run.calls().slice(1)).toEqual([{ call: 'close', resumed: false }])
  })

  it('discards the suspended target when its Host goes away', async () => {
    const run = start('ok')
    await run.next()
    run.child.send(payload())
    await run.next()
    run.child.disconnect()
    expect((await run.exited)[0]).toBe(1)
    expect(run.calls().slice(1)).toEqual([{ call: 'close', resumed: false }])
  })

  it('discards the target and reports a failed resume', async () => {
    const run = start('resume-throws')
    await run.next()
    run.child.send(payload())
    await run.next()
    run.child.send({ type: 'resume' })
    expect(await run.next()).toEqual({ type: 'error', code: 'EIO', win32Code: 6 })
    expect((await run.exited)[0]).toBe(1)
    expect(run.calls().slice(1)).toEqual([{ call: 'resume' }, { call: 'close', resumed: false }])
  })
})
