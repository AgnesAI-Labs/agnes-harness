import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { spawnManagedPosix } from '../src/managed/posix-runtime.js'

// A loaded host can deschedule the daemon after it tells the guardian to stop. The guardian group then exits before
// the daemon reaps it, and the kill that follows the stop grace meets an exited group: macOS answers EPERM. That is a
// stopped service, not a failed stop.
it.skipIf(process.platform === 'win32')(
  'signalling a guardian group that has exited but is not reaped yet is not a failure',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'agh-managed-posix-'))
    try {
      const entry = join(root, 'exit.mjs')
      writeFileSync(entry, '')
      const env = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      )
      const guardian = spawnManagedPosix(process.execPath, [entry], {
        cwd: root,
        env,
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      })
      const exited = new Promise((resolve) => guardian.once('exit', resolve))
      // Stay in this turn until the guardian is a zombie: its exit is not reaped while this code runs.
      const deadline = Date.now() + 10_000
      let state = ''
      while (Date.now() < deadline && !state.startsWith('Z'))
        state = execFileSync('ps', ['-o', 'stat=', '-p', String(guardian.pid)], { encoding: 'utf8' }).trim()
      expect(state).toMatch(/^Z/)
      expect(() => guardian.kill('SIGKILL')).not.toThrow()
      await exited
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  20_000,
)
