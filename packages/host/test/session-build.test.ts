import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createTestHost } from '../testkit/index.js'

it('opens a session with the commit it was built from and the platform it runs on', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'agnes-session-build-'))
  const { host } = await createTestHost({ dataDir, buildCommit: 'c'.repeat(40) })
  try {
    const session = await host.createSession({ cwd: dataDir })
    const [start] = await session.scan({ type: 'session/start', limit: 1 })
    expect(start?.data).toMatchObject({
      commit: 'c'.repeat(40),
      platform: { os: expect.stringMatching(/./), arch: 'x64' },
    })
  } finally {
    await host.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
