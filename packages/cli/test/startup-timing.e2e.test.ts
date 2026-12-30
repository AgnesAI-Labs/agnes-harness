import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'

const launcher = resolve(import.meta.dirname, '../bin/agh')
const built = existsSync(resolve(import.meta.dirname, '../dist/local/agnes.mjs'))

function run(timing: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'agh-timing-'))
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, AGH_HOME: home }
    if (timing) env.AGH_TIMING = '1'
    else delete env.AGH_TIMING
    return spawnSync(process.execPath, [launcher, '--help'], { env, encoding: 'utf8' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

it.skipIf(!built)(
  'marks launcher, bootstrap and main-loaded in order on stderr only, and only when asked',
  () => {
    const plain = run(false)
    const timed = run(true)
    expect(plain.stderr).toBe('')
    expect(timed.stdout).toBe(plain.stdout)
    const marks = [...timed.stderr.matchAll(/^agh-timing (\S+) (\d+\.\d)$/gm)]
    expect(marks.map((m) => m[1])).toEqual([
      'launcher',
      'bootstrap',
      'main-loaded',
      'main-returned',
      'stdio-flush-enter',
      'stdio-flush-leave',
    ])
    const times = marks.map((m) => Number(m[2]))
    expect([...times].sort((a, b) => a - b)).toEqual(times)
  },
)

it('delivers all pending stdout to a live pipe reader that resumes after a delay', async () => {
  const payload = Buffer.alloc(1024 * 1024, 'x')
  const source = new URL('../src/bin.ts', import.meta.url).href
  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '--eval',
      `import { once } from 'node:events';
       import { Writable } from 'node:stream';
       const { runExecutable } = await import(${JSON.stringify(source)});
       // Windows can block on stdout writes. Queue bytes now and forward them once the parent reads.
       const pipe = process.stdout;
       const readerReady = once(process.stdin, 'data');
       const stdout = new Writable({
         write(chunk, _encoding, done) {
           void readerReady.then(() => pipe.write(chunk, done)).catch(done);
         },
       });
       Object.defineProperty(process, 'stdout', { value: stdout });
       process.argv = [process.execPath, 'fixture', '--version'];
       stdout.write(Buffer.alloc(${payload.length}, 'x'));
       await runExecutable();`,
    ],
    { env: { ...process.env, AGH_TIMING: '1' }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 45_000 },
  )
  const closed = once(child, 'close')
  void closed.catch(() => undefined)
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (text) => {
    stderr += text
  })
  try {
    await vi.waitFor(() => expect(stderr).toContain('stdio-flush-enter'), { timeout: 35_000 })
    await delay(1_600)
    expect(stderr).not.toContain('stdio-flush-leave')
    const chunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    const released = once(child.stdin, 'finish')
    child.stdin.end('read')
    await released
    await expect(closed).resolves.toEqual([0, null])
    const output = Buffer.concat(chunks)
    expect(output.subarray(0, payload.length).equals(payload)).toBe(true)
    expect(output.subarray(payload.length).toString()).toMatch(/^agh /u)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed.catch(() => undefined)
  }
}, 60_000)

it.skipIf(process.platform === 'win32').each(['separate', 'merged', 'slow'])(
  'exits through real headless executable shutdown on a %s POSIX pipe',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'agh-print-pipe-'))
    const path = join(root, 'fifo')
    expect(spawnSync('mkfifo', [path]).status).toBe(0)
    const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const writer = openSync(path, constants.O_WRONLY)
    const fixture = resolve(import.meta.dirname, 'fixtures/print-pipe.ts')
    const child = spawn(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), fixture, '-p', 'reply', '--mode', 'stream-json'],
      {
        cwd: root,
        env: { ...process.env, AGH_HOME: root, AGH_TELEMETRY_DISABLED: '1' },
        stdio: ['ignore', writer, mode === 'merged' ? writer : 'pipe'],
        timeout: 60_000,
      },
    )
    closeSync(writer)
    const chunks: Buffer[] = []
    const take = () => {
      const buf = readAvailable(reader, 4096)
      if (buf.length) chunks.push(buf)
      return buf.length
    }
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = mode === 'slow' ? setInterval(take, 5) : undefined
    try {
      const [code, signal] = await once(child, 'exit')
      expect(signal, stderr).toBeNull()
      expect(code, stderr).toBe(mode === 'slow' ? 0 : 1)
      if (mode === 'separate') expect(stderr).toMatch(/stdout.*incomplete/i)
      if (mode === 'slow') {
        while (take()) {
          /* read the tail after exit */
        }
        const frames = Buffer.concat(chunks)
          .toString()
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        expect(frames.at(-1)).toMatchObject({ v: 'agnes-cli-result/v1', exitCode: 0 })
        // The whole ledger of the session, from the row that says what ran.
        expect(frames[0].event).toMatchObject({
          type: 'session/start',
          data: { preset: 'standard', platform: { os: process.platform } },
        })
        const sequences = frames.slice(0, -1).map((frame) => frame.event.seq)
        expect(sequences.length).toBeGreaterThan(1)
        expect(sequences).toEqual(sequences.map((_, i) => i + 1))
        expect(frames.at(-2)?.event.type).toBe('turn/end')
      }
    } finally {
      clearInterval(timer)
      if (child.exitCode === null && child.signalCode === null) child.kill()
      closeSync(reader)
      rmSync(root, { recursive: true, force: true })
    }
  },
  70_000,
)

it.skipIf(process.platform === 'win32')(
  'exits with an unread merged FIFO switched back to blocking',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'agh-reblocked-'))
    try {
      const fixtures = resolve(import.meta.dirname, 'fixtures')
      const { stdout } = await promisify(execFile)(
        'python3',
        [
          join(fixtures, 'reblocked-fifo.py'),
          process.execPath,
          '--import',
          import.meta.resolve('tsx'),
          join(fixtures, 'print-pipe.ts'),
          '-p',
          'reply',
          '--mode',
          'stream-json',
        ],
        { cwd: root, env: { ...process.env, AGH_HOME: root, AGH_TELEMETRY_DISABLED: '1' }, timeout: 60_000 },
      )
      const result = JSON.parse(stdout)
      expect(result.code).toBe(1)
      expect(result.elapsed).toBeGreaterThanOrEqual(10)
      expect(result.elapsed).toBeLessThan(15)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  70_000,
)

function readAvailable(fd: number, length: number): Buffer {
  const buf = Buffer.alloc(length)
  try {
    return buf.subarray(0, readSync(fd, buf))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EAGAIN') return buf.subarray(0, 0)
    throw error
  }
}

it.skipIf(process.platform === 'win32')(
  'delivers the complete default export during sustained slow reading',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'agh-export-pipe-'))
    const args = [
      '--import',
      import.meta.resolve('tsx'),
      resolve(import.meta.dirname, 'fixtures/print-pipe.ts'),
    ]
    const options = {
      cwd: root,
      env: { ...process.env, AGH_HOME: root, AGH_TELEMETRY_DISABLED: '1' },
      timeout: 60_000,
    }
    try {
      const seed = spawnSync(process.execPath, [...args, '-p', 'reply', '--mode', 'json'], options)
      expect(seed.status, seed.stderr.toString()).toBe(0)
      const { sessionId } = JSON.parse(seed.stdout.toString())
      const command = [...args, 'export', sessionId]
      const path = join(root, 'expected.ndjson')
      const file = spawnSync(process.execPath, [...command, '--out', path], options)
      expect(file.status, file.stderr.toString()).toBe(0)
      const expected = readFileSync(path)
      expect(expected.length).toBeGreaterThan(256 * 1024)
      const fifo = join(root, 'fifo')
      expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
      const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK)
      const writer = openSync(fifo, constants.O_WRONLY)
      const child = spawn(process.execPath, command, { ...options, stdio: ['ignore', writer, 'pipe'] })
      closeSync(writer)
      let firstByte = 0
      const chunks: Buffer[] = []
      const timer = setInterval(() => {
        const chunk = readAvailable(reader, 1024)
        if (chunk.length) {
          firstByte ||= performance.now()
          chunks.push(chunk)
        }
      }, 85)
      let stderr = ''
      child.stderr?.on('data', (chunk) => {
        stderr += chunk
      })
      try {
        const [code, signal] = await once(child, 'exit')
        clearInterval(timer)
        expect(signal, stderr).toBeNull()
        expect(code, stderr).toBe(0)
        expect(firstByte).toBeGreaterThan(0)
        expect(performance.now() - firstByte).toBeGreaterThan(10_000)
        for (let tail = readAvailable(reader, 65536); tail.length; tail = readAvailable(reader, 65536))
          chunks.push(tail)
        expect(Buffer.concat(chunks).equals(expected)).toBe(true)
      } finally {
        clearInterval(timer)
        if (child.exitCode === null && child.signalCode === null) child.kill()
        closeSync(reader)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  150_000,
)

it.skipIf(!built || process.platform === 'win32')(
  'honors output admission and the FIFO deadline through all three shipped entries',
  async () => {
    const { stdout } = await promisify(execFile)('python3', [
      resolve(import.meta.dirname, 'fixtures/distribution-output.py'),
      process.execPath,
      launcher,
      resolve(import.meta.dirname, '../dist/local'),
      fileURLToPath(import.meta.resolve('@agnes/system-node/native')),
    ])
    const rows = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(rows).toHaveLength(process.platform === 'linux' ? 22 : 6)
  },
  60_000,
)
