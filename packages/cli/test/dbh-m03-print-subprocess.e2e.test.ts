// Deep Bug Hunt M-03, supplementary dynamic source (adversarial-tester, group A). Test-only.
// A real child process: production main() -p with the real process.stdin pipe, a real OS SIGINT and
// the real hardExit; real test Host via fixtures/dbh-m06-slow-acp-cli.ts. Asserts the CORRECT
// behaviour, so a failure reproduces the defect.
// Oracle: boot/signals.ts:18; cli-package design :126; sibling modes/tui.ts:79-81.
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const fixture = fileURLToPath(new URL('./fixtures/dbh-m06-slow-acp-cli.ts', import.meta.url))
// On Windows child.kill('SIGINT') delivers no signal the child can handle: Node terminates it at once.
const posixSignals = process.platform !== 'win32'

async function runPrint(signalFirst: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'dbh-m03-sub-'))
  const dataDir = join(root, 'host')
  const home = join(root, 'home')
  mkdirSync(dataDir)
  mkdirSync(home)
  const child = spawn(process.execPath, ['--import', 'tsx', fixture, '-p', 'x', '--cwd', dataDir], {
    env: {
      ...process.env,
      AGH_HOME: home,
      AGNES_ACP_FIXTURE_DIR: dataDir,
      DBH_TURN_MS: '1',
      DBH_ANNOUNCE_LADDER: '1',
      TMPDIR: root,
      TMP: root,
      TEMP: root,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (c) => {
    stdout += String(c)
  })
  child.stderr.on('data', (c) => {
    stderr += String(c)
  })
  child.stdin.on('error', () => undefined)
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const killer = setTimeout(() => child.kill('SIGKILL'), 40_000)
  try {
    for (const deadline = performance.now() + 30_000; !stderr.includes('dbh: SIGINT listener installed'); ) {
      if (performance.now() > deadline || child.exitCode !== null)
        throw new Error(`no ladder; stderr=${stderr}`)
      await new Promise((r) => setTimeout(r, 2))
    }
    if (signalFirst) child.kill('SIGINT')
    // Give the signal time to be delivered and handled before the prompt material arrives.
    await new Promise((r) => setTimeout(r, 200))
    child.stdin.end('piped')
    const exit = await exited
    return { ...exit, modelCalled: stderr.includes('dbh: turn started'), stdout, stderr }
  } finally {
    clearTimeout(killer)
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
    rmSync(root, { recursive: true, force: true })
  }
}

describe('DBH M-03 subprocess: real SIGINT before piped stdin reaches EOF', () => {
  it('control: no signal, the prompt reaches the model and exits 0', async () => {
    const r = await runPrint(false)
    expect({ code: r.code, modelCalled: r.modelCalled }, r.stderr).toEqual({ code: 0, modelCalled: true })
  }, 60_000)

  it.runIf(posixSignals)(
    'SIGINT first: no prompt reaches the model, exit 130',
    async () => {
      const r = await runPrint(true)
      expect(
        { code: r.code, signal: r.signal, modelCalled: r.modelCalled },
        `stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr.slice(-300))}`,
      ).toEqual({ code: 130, signal: null, modelCalled: false })
    },
    60_000,
  )
})

it.runIf(posixSignals).each([
  { stage: 'after the completed frame', flags: [], expected: 0 },
  { stage: 'during detach', flags: ['--keep-background-jobs'], expected: 143 },
])(
  'real double SIGTERM $stage leaves the process with its only terminal frame’s code',
  async ({ flags, expected }) => {
    const home = mkdtempSync(join(tmpdir(), 'agh-signal-result-'))
    const script = fileURLToPath(new URL('./fixtures/print-terminal-signal.ts', import.meta.url))
    try {
      const result = await new Promise<{ code: string | number; stdout: string; stderr: string }>(
        (resolve, reject) => {
          execFile(
            process.execPath,
            [
              '--import',
              'tsx',
              script,
              '-p',
              'q',
              '--mode=stream-json',
              '--connect',
              'unix:///test',
              ...flags,
            ],
            {
              env: { ...process.env, AGH_HOME: home },
              timeout: 25_000,
              killSignal: 'SIGKILL',
            },
            (error, stdout, stderr) => {
              if (error && typeof error.code !== 'number') reject(error)
              else resolve({ code: error?.code ?? 0, stdout, stderr })
            },
          ).stdin?.end()
        },
      )
      expect(result.stderr).toContain('second SIGTERM delivered')
      expect(result.code, result.stderr).toBe(expected)
      const rows = result.stdout
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(rows.slice(0, -1).map((row) => row.event?.seq)).toEqual([1, 2, 3])
      expect(rows.at(-1)).toMatchObject({
        v: 'agnes-cli-result/v1',
        exitCode: result.code,
        reason: expected === 0 ? 'completed' : 'aborted',
        lastSeq: 3,
      })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
  30_000,
)
