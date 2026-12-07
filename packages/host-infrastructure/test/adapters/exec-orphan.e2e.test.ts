import { expect, it } from 'vitest'
import { createExec } from '../../src/adapters/exec.js'

it.skipIf(process.platform === 'win32')(
  'finishes a reaped leader with output pipes held by a detached grandchild',
  async () => {
    const grandchild = `process.stdout.on('error', () => process.exit(0));
    setInterval(() => process.stdout.write('.'), 100); setTimeout(() => process.exit(), 8000)`
    const leader = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}],
    { detached: true, stdio: ['ignore','inherit','inherit'] }); child.unref(); process.stdout.write('finished')`
    const exec = createExec()
    try {
      const result = await exec.run([process.execPath, '-e', leader], { cwd: process.cwd(), timeoutMs: 4000 })
      expect(result).toMatchObject({ code: 0, timedOut: false, stdout: expect.stringContaining('finished') })
    } finally {
      await exec.killAll()
    }
  },
)
