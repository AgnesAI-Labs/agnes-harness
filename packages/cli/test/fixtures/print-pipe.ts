import { execFileSync } from 'node:child_process'
import { createTestHost } from '@agnes/host/testkit'
import { runExecutable } from '../../src/bin.js'
import { say, testDeps } from '../boot-host.js'

// A process inheriting these open file descriptions can restore blocking mode after Node opened stdio.
execFileSync('python3', ['-c', 'import os; os.set_blocking(1, True)'], {
  stdio: ['ignore', process.stdout, process.stderr],
})
const dir = process.cwd()
await runExecutable(
  testDeps(dir, {
    createHostImpl: async () =>
      (await createTestHost({ dataDir: dir, script: [say('x'.repeat(256 * 1024))] })).host,
  }),
)
