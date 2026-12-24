import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { verifyDebug } from '../../../../cua-macos/scripts/artifact.mjs'
import { macNativeAction } from '../../../src/runtime/mac.js'
import { macInstaller } from '../../../src/runtime/mac-install.js'
import { setup } from '../../fixtures/desktop.js'

// Only substitute the installation root. Keep the real uid, signed binary, locks,
// permission probes and admission path. Never install into the login user's home.
const isolated = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async (load) => {
  const os = await load<typeof import('node:os')>()
  return {
    ...os,
    userInfo: () => ({ ...os.userInfo(), homedir: isolated.home }),
  }
})

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'reviews repeated Mac capability reads across refusal and shutdown without UI access',
  async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'agh-summary-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    isolated.home = root
    expect(userInfo().homedir).toBe(root)
    const scope = { home: join(root, 'profile'), profile: 'local-dev' }
    const payload = verifyDebug()
    const installer = macInstaller(payload, root, scope)
    installer.install()
    installer.verify()
    const { origin, id } = setup()
    const mount = macNativeAction(payload, scope.profile, scope.home)
    const row = mount(origin, { integrity: 'test', current: () => true })
    if (!row) throw Error('Missing row')
    const { review, lifecycle } = row
    const description = review.textModelDescription?.()
    expect(description).toMatch(/structured observations/i)
    expect(description).not.toMatch(/\b(vision|som|pixels?|frame)\b/i)
    const signal = AbortSignal.timeout(45000)
    const input = { method: 'getCapabilities', params: {} }
    const call = () => ({ ...id, generation: review.generation, toolUseId: randomUUID() })
    const source = { text: 'Check permissions', seq: 1 }
    await lifecycle.open(signal)
    try {
      for (let i = 1; i <= 20; i++) {
        if (i === 11) {
          expect(
            await review.prepare(
              call(),
              { method: 'listWindows', params: { appHandle: 'unpaired' } },
              signal,
              source,
            ),
          ).toEqual({ kind: 'deny', code: 'STALE_TARGET' })
        }
        const invocation = call()
        const ready = await review.prepare(invocation, input, signal, source)
        if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
        expect(await review.recheck(invocation, ready.reviewId, signal)).toEqual(ready)
        expect(review.commitCheck(invocation, ready)).toBe(true)
        const handle = await review.issuePermit(
          invocation,
          {
            ...ready,
            generation: review.generation,
            attempt: 1,
            authorizationId: randomUUID(),
            effectId: randomUUID(),
            intentSeq: String(i),
          },
          signal,
        )
        const result = await review.invocation(handle).invoke(invocation.toolUseId, input, signal)
        expect(result).toMatchObject({
          platform: 'darwin',
          systemInput: false,
          permissions: { accessibility: expect.any(Boolean), screenRecording: expect.any(Boolean) },
        })
        expect(lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' })
      }
    } finally {
      await lifecycle.close('exit')
    }
    const write = {
      method: 'invoke',
      params: { appHandle: 'app', windowId: 'w', elementId: 'e', snapshotId: 'o' },
    }
    for (const request of [input, write]) {
      expect(await review.prepare(call(), request, signal, source)).toEqual({
        kind: 'deny',
        code: 'NOT_CURRENT',
      })
    }
    installer.uninstall()
  },
  60000,
)
