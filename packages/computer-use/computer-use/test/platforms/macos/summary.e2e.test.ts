import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { macInstaller } from '@agnes/cua-macos/install'
import { paired } from '@agnes/cua-macos/pair'
import { readRegistry } from '@agnes/cua-macos/registry'
import { expect, it, onTestFinished } from 'vitest'
import { verifyDebug } from '../../../../cua-macos/scripts/artifact.mjs'
import { macNativeAction } from '../../../src/platforms/macos/index.js'
import { setup } from '../../fixtures/desktop.js'

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'reviews repeated Mac capability reads across refusal and shutdown without UI access',
  async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'agh-summary-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    // The native guide verifies the real installation path using getpwuid.
    // Only register a temporary owner of the already installed, matching pair.
    const { homedir } = userInfo()
    const scope = { home: root, profile: 'local-dev' }
    const payload = verifyDebug()
    const before = readRegistry(homedir, 'debug')
    if (!before?.current || before.pending || before.current.digest !== paired(payload).digest)
      throw Error('Expected a matching managed debug installation')
    const installer = macInstaller(payload, homedir, scope)
    installer.install()
    onTestFinished(() => {
      const proof = installer.removal()
      expect(proof.otherOwners).toBeGreaterThan(0)
      expect(installer.uninstall(proof)).toBe('retained')
      expect(readRegistry(homedir, 'debug')?.owners).toEqual(before.owners)
    })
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
  },
  60000,
)
