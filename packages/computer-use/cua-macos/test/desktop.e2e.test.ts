import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createActionApi } from '@agnes/cua/protocol'
import type { Call, LaunchSpec } from '@agnes/cua-contract'
import { expect, it } from 'vitest'
import { verifyDebug } from '../scripts/artifact.mjs'
import { createProvider, macControlStamp, macDevelopmentDial } from '../src/index.js'

const dir = fileURLToPath(new URL(`../dist/native/darwin-${process.arch}/`, import.meta.url))
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const stage = (name: string) => readFileSync(join(dir, 'staged', name))

// Full live coverage always includes the visual checks. Allow AX-only development
// without starting a screen capture from a fresh, temporary app on every run.
const live = process.env.AGH_CUA_MACOS_LIVE === '1'
it.skipIf(!live && process.env.AGH_CUA_MACOS_AX_ONLY !== '1')(
  live
    ? 'runs the signed app against two isolated AppKit windows and verifies background changes'
    : 'runs the signed two-window AX journey without screen capture',
  async () => {
    const raw = stage('manifest.json')
    const m = JSON.parse(raw.toString())
    const pair = verifyDebug()
    expect(m.channel).toBe('debug')
    expect(pair.debugIdentity).toMatch(/^[A-F0-9]{40}$/)
    expect(m.capabilitySet).toBe('macos-ax-v1')
    expect(raw.toString('base64')).toBe(pair.manifest)
    expect(verify(null, raw, readFileSync(join(dir, 'raw/debug.pub')), stage('manifest.sig'))).toBe(true)
    expect(sha(stage('helper.zip'))).toBe(m.sha256)
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'agh-mac-'))
    try {
      execFileSync('/usr/bin/unzip', ['-q', join(dir, 'staged/helper.zip'), '-d', root])
      const app = join(root, 'AGH Computer Use.app')
      const spec: LaunchSpec = {
        platform: 'darwin',
        arch: process.arch as 'arm64' | 'x64',
        device: 'demo',
        desktop: 'local',
        helperBuild: m.helperBuild,
        manifestDigest: sha(raw),
        protocol: 2,
      }
      const ticket = randomUUID()
      const desktopControl = macControlStamp(join(app, 'Contents/MacOS/AGH Computer Use'))
      const install = {
        desktopControl,
        app,
        debugIdentity: pair.debugIdentity,
        capabilitySet: m.capabilitySet,
        contractSha256: m.contractSha256,
        helperBuild: m.helperBuild,
        manifestDigest: sha(raw),
        executableSha256: sha(readFileSync(join(app, 'Contents/MacOS/AGH Computer Use'))),
        grantCurrent: () => true,
        consumeMethod: (_: unknown, op: { permit: string }) => op.permit === ticket,
      }
      const signal = AbortSignal.timeout(25000)
      const provider = createProvider(macDevelopmentDial(install, { kind: 'sample' }))
      await expect(provider.connect({ ...spec, manifestDigest: '0'.repeat(64) }, signal)).rejects.toThrow(
        'UNVERIFIED_HELPER',
      )
      const conn = await provider.connect(spec, signal)
      try {
        const call: Call = {
          actor: 'tester',
          profile: 'sample',
          generation: 'v1',
          device: 'demo',
          desktop: 'local',
          rootId: 'root',
          session: 's',
          lane: 'main',
          toolUseId: 't',
          cancelEpoch: desktopControl.controlEpoch,
          definitionFingerprint: 'test',
          permissionMode: 'app',
        }
        const lease = await conn.open(call, signal)

        const act = createActionApi((op) =>
          conn.operate(
            lease,
            {
              request: JSON.stringify(op),
              toolUseId: randomUUID(),
              operationId: randomUUID(),
              grantRevision: 1,
              cancelEpoch: lease.epoch,
              permit: ticket,
            },
            signal,
          ),
        )
        await expect(act.getApp({ selector: 'foreign' })).rejects.toThrow()
        const { appHandle } = await act.getApp({ selector: 'selected' })
        const rows = await act.listWindows({ appHandle })
        expect(rows).toHaveLength(2)
        const a = rows.find((w) => w.title === 'Sample A')
        const b = rows.find((w) => w.title === 'Sample B')
        if (!a || !b || a.windowId === b.windowId) throw Error('Missing sample')
        const window = { appHandle, windowId: a.windowId }
        const observe = async (windowId = a.windowId) => {
          const state = await act.getState({ appHandle, windowId, details: true })
          const nodes = state.tree
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
          const element = (role: string) => {
            const matches = nodes.filter((n) => n.role === role)
            expect(matches).toHaveLength(1)
            return { appHandle, windowId, snapshotId: state.snapshotId, elementId: matches[0].elementId }
          }
          return { state, nodes, element }
        }
        await expect(act.show(window)).rejects.toThrow()
        await expect(act.activate({ appHandle })).rejects.toThrow()
        const first = await observe()
        const editor = first.element('AXTextArea')
        const text = '月光照在窗前\n\n风过一池星影 👩🏽‍🔬'
        expect(await act.setValue({ ...editor, value: text })).toMatchObject({ dispatched: true })
        await expect(act.setValue({ ...editor, value: 'again' })).rejects.toThrow()
        const after = await observe()
        expect(after.nodes.some((n) => n.role === 'AXTextArea' && n.hasValue)).toBe(true)
        await expect(
          act.selectText({ ...after.element('AXTextArea'), text: '月光', selectionType: 'cursor_after' }),
        ).resolves.toMatchObject({ dispatched: true })
        const fresh = await observe()
        const box = fresh.element('AXCheckBox')
        const names = await act.listActions(box)
        expect(names.length).toBeGreaterThan(0)
        expect(await act.getActionSchema({ action: names[0] })).toMatchObject({ additionalProperties: false })
        await expect(act.invoke({ ...box, windowId: b.windowId })).rejects.toThrow()
        const current = await observe()
        expect(await act.invoke(current.element('AXCheckBox'))).toMatchObject({ dispatched: true })
        const next = await observe()
        expect(await act.performAction({ ...next.element('AXCheckBox'), action: names[0] })).toMatchObject({
          dispatched: true,
        })
        if (live) {
          const image = await act.screenshot(window)
          expect(image.mimeType).toBe('image/png')
          expect(Buffer.from(image.data, 'base64').subarray(0, 4)).toEqual(Buffer.from([137, 80, 78, 71]))
        }
        const protectedDraft = await observe(b.windowId)
        await expect(
          act.setValue({ ...protectedDraft.element('AXTextArea'), value: 'replacement' }),
        ).rejects.toThrow()
        expect((await observe(b.windowId)).nodes.some((n) => n.role === 'AXTextArea' && n.hasValue)).toBe(
          true,
        )
        expect(await conn.close(lease, signal)).toMatchObject({ cleanup: 'clear', inFlight: [] })
        await expect(act.listWindows({ appHandle })).rejects.toThrow()
      } finally {
        await conn.dispose()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  30000,
)

it.skipIf(process.env.AGH_CUA_DENIED_LAB !== '1')(
  'declines a Desktop pairing without AX or screen permission before emitting an offer or pixels',
  ({ skip }) => {
    const manifest = stage('manifest.json')
    expect(verify(null, manifest, readFileSync(join(dir, 'raw/debug.pub')), stage('manifest.sig'))).toBe(true)
    expect(JSON.parse(manifest.toString())).toMatchObject({
      channel: 'debug',
      sha256: sha(stage('helper.zip')),
    })
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'agh-denied-'))
    try {
      execFileSync('/usr/bin/unzip', ['-q', join(dir, 'staged/helper.zip'), '-d', root])
      const bin = join(root, 'AGH Computer Use.app/Contents/MacOS/AGH Computer Use')
      const digest = sha(readFileSync(bin))
      const wrong = spawnSync(bin, ['--launch', '--capability-status', '0'.repeat(64)], {
        env: {},
        timeout: 5000,
      })
      expect(wrong.status).toBe(78)
      expect(wrong.stdout).toHaveLength(0)
      const permissions = JSON.parse(
        execFileSync(bin, ['--launch', '--capability-status', digest], { env: {}, timeout: 7000 }).toString(),
      )
      if (permissions.accessibility && permissions.screen) return skip('Already authorized')
      expect([permissions.accessibility, permissions.screen]).toContain(false)
      expect(spawnSync(bin, ['--desktop-session'], { env: {}, timeout: 5000 }).status).toBe(77)
      const result = spawnSync(bin, ['--launch', '--desktop-session', digest], {
        env: {},
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      })
      expect(result.status).toBe(77)
      for (const channel of [1, 3, 4, 5, 6]) expect(result.output[channel]).toHaveLength(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  15000,
)
