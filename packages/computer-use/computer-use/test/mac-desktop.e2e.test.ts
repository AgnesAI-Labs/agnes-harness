import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProvider, macControlStamp, macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { debugInputs } from '../../cua-macos/scripts/artifact.mjs'
import { validateDistribution } from '../src/installer/index.js'
import { createToolDefinition } from '../src/plugin.js'
import { createDesktopGrants } from '../src/runtime/index.js'
import { metadata, setup } from './fixtures/desktop.js'

const base = fileURLToPath(new URL(`../../cua-macos/dist/native/darwin-${process.arch}/`, import.meta.url))
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex')

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'runs 20 mixed actions through the signed Mac helper and invalidates a prepared write on revocation',
  async () => {
    const read = (name: string) => readFileSync(join(base, 'staged', name))
    const manifest = read('manifest.json')
    const m = JSON.parse(manifest.toString())
    const bundle = validateDistribution(
      { manifest, signature: read('manifest.sig'), archive: read('helper.zip') },
      {
        channel: 'debug',
        triple: `darwin-${process.arch}`,
        minimumSequence: 1,
        identity: { kind: 'apple', id: 'ai.agnes.computer-use.debug', publisher: debugInputs().identity },
        protocol: { min: 2, max: 2 },
        contractSha256: m.contractSha256,
        pairedManifestSha256: sha(manifest),
        keys: new Map([
          [
            'debug-local',
            {
              channel: 'debug',
              revoked: false,
              publicKey: createPublicKey(readFileSync(join(base, 'raw/debug.pub'))),
            },
          ],
        ]),
      },
    )
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agh-plugin-'))
    try {
      execFileSync('/usr/bin/unzip', ['-q', join(base, 'staged/helper.zip'), '-d', dir])
      const app = join(dir, bundle.manifest.entry)
      const desktopControl = macControlStamp(join(app, 'Contents/MacOS/AGH Computer Use'))
      const call = { ...syntheticCall, cancelEpoch: desktopControl.controlEpoch }
      const helperBuild = bundle.manifest.helperBuild

      const pending = new Set<string>()
      const { ports, state } = syntheticDesktop(call)
      state.facts.helperBuild = helperBuild
      let revision = 0
      let identity = ''
      const signal = AbortSignal.timeout(20000)
      const grants = createDesktopGrants(metadata(), {
        epoch: () => 1,
        async decide(_, card) {
          identity = card.identity
          return { decisionId: randomUUID(), lifetime: 'session' }
        },
        current: () => true,
        async drain() {
          await assembly.control(call.session, 'stop', signal)
        },
      })
      const provider = createProvider(
        macDevelopmentDial({
          desktopControl,
          app,
          helperBuild,
          manifestDigest: bundle.digest,
          executableSha256: sha(readFileSync(join(app, 'Contents/MacOS/AGH Computer Use'))),
          contractSha256: m.contractSha256,
          grantCurrent: (_, r) => revision === r,
          consumeMethod: (_, op) => pending.delete(op.permit),
        }),
      )
      const { assembly, origin, id, view } = setup({
        provider,
        ports: { ...ports, readGrant: grants.readGrant },
        current: () => revision === 1,
        issue: async () => {
          const key = randomUUID()
          pending.add(key)
          return key
        },
        target: {
          platform: 'darwin',
          arch: process.arch,
          device: call.device,
          desktop: call.desktop,
          helperBuild,
          manifestDigest: bundle.digest,
          protocol: 2,
        },
        bind: (ctx) => ({ call: { ...call, toolUseId: ctx.toolUseId }, view }),
        async requestAccess(ctx, card, s) {
          const allowed = await grants.requestAccess(ctx, card, s)
          revision = (await grants.readGrant(ctx, card.identity, s)).revision
          return allowed
        },
        status: () => ({
          enabled: true,
          runtime: 'ready',
          installation: {
            state: 'verified',
            revision: 1,
            installedBuild: helperBuild,
            activeLeases: 0,
            otherOwners: 0,
            inFlightWrites: 0,
            cleanup: 'clear',
          },
          permissions: [],
          controlEpoch: desktopControl.controlEpoch,
        }),
      })
      const native = assembly.nativeAction(origin)
      if (!native) throw new Error('not admitted')
      const { review, lifecycle } = native
      const tool = createToolDefinition('text')
      let seq = 0
      async function run(input: Record<string, unknown>, revoke = false) {
        const invocation = { ...id, toolUseId: randomUUID() }
        let prepared = await review.prepare(invocation, input, signal)
        if (prepared.kind === 'access') {
          expect(revision).toBe(0)
          expect(await review.requestAccess?.(invocation, prepared, signal)).toBe(true)
          prepared = await review.prepare(invocation, input, signal)
        }
        if (!('reviewId' in prepared)) throw new Error(input.method + ' ' + prepared.kind)
        expect(await review.recheck(invocation, prepared.reviewId, signal)).toEqual(prepared)
        if (revoke) {
          revision = await grants.revoke(call, identity, revision)
          expect(review.commitCheck(invocation, prepared)).toBe(false)
          await expect(review.recheck(invocation, prepared.reviewId, signal)).rejects.toThrow()
          return
        }
        expect(review.commitCheck(invocation, prepared)).toBe(true)
        const token = await review.issuePermit(
          invocation,
          {
            ...prepared,
            generation: call.generation,
            authorizationId: randomUUID(),
            decisionId: randomUUID(),
            effectId: randomUUID(),
            intentSeq: String(++seq),
            attempt: 1,
          },
          signal,
        )
        const result = await tool.execute(input, {
          session: { toolUseId: invocation.toolUseId },
          nativeActionInvocation: review.invocation(token),
          signal,
        } as never)
        const value = JSON.parse(result.content[0].text)

        expect(JSON.stringify(result)).not.toMatch(/privateImage|historyScreenshots|imageRef|iVBOR/)
        return value
      }
      try {
        await lifecycle.open(signal)
        const { appHandle } = await run({ method: 'getApp', params: { selector: 'selected' } })
        expect(revision).toBe(1)
        const listing = () => run({ method: 'listWindows', params: { appHandle } })
        const observe = async () => {
          const rows = await listing()
          const matches = rows.filter((w: { title: string }) => w.title === 'Sample A')
          expect(matches).toHaveLength(1)
          const window = { appHandle, windowId: matches[0].windowId }
          const { tree, snapshotId } = await run({ method: 'getState', params: window })
          const nodes = tree
            .split('\n')
            .filter(Boolean)
            .map((s: string) => JSON.parse(s))
          const field = (role: string) => nodes.find((n: { role: string }) => n.role === role)
          return { editor: field('AXTextArea'), box: field('AXCheckBox'), params: { ...window, snapshotId } }
        }
        const initial = await observe()
        expect(initial.editor.hasValue).toBe(false)
        expect(
          await run({
            method: 'setValue',
            params: {
              ...initial.params,
              elementId: initial.editor.elementId,
              value: '月光照在窗前\n\n风过一池星影 👩🏽‍🔬',
            },
          }),
        ).toMatchObject({ dispatched: true })
        for (let i = 0; i < 4; i++) {
          const fresh = await observe()
          expect(fresh.editor.hasValue).toBe(true)
          expect(
            await run({ method: 'invoke', params: { ...fresh.params, elementId: fresh.box.elementId } }),
          ).toMatchObject({ dispatched: true })
        }
        expect(await listing()).toHaveLength(2)
        expect(await listing()).toHaveLength(2)
        const current = await observe()
        expect(seq).toBe(20)
        await run({ method: 'invoke', params: { ...current.params, elementId: current.box.elementId } }, true)
        expect(pending.size).toBe(0)
      } finally {
        expect.soft(await lifecycle.close('exit')).toEqual({ state: 'settled' })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  25000,
)
