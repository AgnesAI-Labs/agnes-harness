import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { verifyDebug } from '../../cua-macos/scripts/artifact.mjs'
import { capabilityStatus, probe } from '../src/runtime/mac-device.js'
import { type MacPayload, macInstaller } from '../src/runtime/mac-install.js'

const empty: MacPayload = { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' }

function temporaryHome() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'agh-mac-install-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  return home
}

it('reports absence without creating a directory and refuses a redirected Applications folder', () => {
  const home = temporaryHome()
  const installer = macInstaller(empty, home)
  expect(installer.app).toBe(join(home, 'Applications/AGH Computer Use.app'))
  expect(installer.verify).toThrow(/^NOT_INSTALLED$/)
  expect(installer.install).toThrow()
  expect(readdirSync(home)).toEqual([])
  const foreign = temporaryHome()
  symlinkSync(foreign, join(home, 'Applications'))
  expect(installer.verify).toThrow('UNVERIFIED_HELPER')
  expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
  expect(readdirSync(foreign)).toEqual([])
})

const live = process.env.AGH_CUA_MACOS_LIVE === '1' || (process.platform === 'darwin' && !!process.env.CI)
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

it.skipIf(!live && process.env.AGH_CUA_DENIED_LAB !== '1')(
  'rejects a stale runtime between two independent App connections without reusing readiness',
  async () => {
    const installer = macInstaller(verifyDebug(), temporaryHome())
    installer.install()
    const current = installer.verify()
    const first = await probe(current)
    expect(first).toMatchObject({
      connection: 'verified',
      permissions: { accessibility: expect.any(Boolean), screenRecording: expect.any(Boolean) },
    })
    const stale = { ...current, executableSha256: '0'.repeat(64) }
    expect(await probe(stale)).toMatchObject({
      connection: 'version',
      ready: false,
      permissions: { accessibility: null, screenRecording: null },
    })
    const fresh = await probe(installer.verify())
    expect(fresh).toMatchObject({ connection: 'verified' })
    const worker = capabilityStatus(current)
    expect(fresh.permissions).toEqual({
      accessibility: worker.accessibility,
      screenRecording: worker.screen,
    })
    expect(fresh.ready).toBe(fresh.available && !worker.locked && worker.accessibility && worker.screen)
  },
  45000,
)

it.skipIf(!live)('requires the embedded pair and preserves foreign apps and links', () => {
  const home = temporaryHome()
  const payload = verifyDebug()
  for (const key of ['manifest', 'signature', 'archive', 'publicKey', 'contractSha256'] as const) {
    const changed = { ...payload, [key]: payload[key].replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }
    expect(macInstaller(changed, home).install).toThrow('UNTRUSTED_DISTRIBUTION')
    expect(readdirSync(home)).toEqual([])
  }
  const installer = macInstaller(payload, home)
  mkdirSync(join(home, 'Applications'))
  symlinkSync(join(home, 'missing'), installer.app)
  expect(installer.install).toThrow('UNVERIFIED_HELPER')
  expect(lstatSync(installer.app).isSymbolicLink()).toBe(true)
  unlinkSync(installer.app)
  mkdirSync(installer.app, { mode: 0o700 })
  const foreign = join(installer.app, 'mine')
  writeFileSync(foreign, 'keep')
  expect(installer.install).toThrow('UNVERIFIED_HELPER')
  expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
  expect(readFileSync(foreign, 'utf8')).toBe('keep')
})

it.skipIf(!live)(
  'verifies every use and removes only the exact idle signed app',
  () => {
    const home = temporaryHome()
    const payload = verifyDebug()
    const installer = macInstaller(payload, home)
    const { app } = installer
    const bin = join(app, 'Contents/MacOS/AGH Computer Use')
    const manifest = Buffer.from(payload.manifest, 'base64')
    installer.install()
    const inode = lstatSync(app).ino
    installer.install()
    expect(lstatSync(app).ino).toBe(inode)
    expect(installer.verify()).toEqual({
      app,
      manifestDigest: sha(manifest),
      executableSha256: sha(readFileSync(bin)),
      helperBuild: JSON.parse(manifest.toString()).helperBuild,
      contractSha256: payload.contractSha256,
    })
    expect(capabilityStatus(installer.verify())).toEqual({
      locked: expect.any(Boolean),
      accessibility: expect.any(Boolean),
      screen: expect.any(Boolean),
      inputMonitoring: expect.any(Boolean),
      helperBuild: JSON.parse(manifest.toString()).helperBuild,
    })
    const fd = openSync(bin, 'r')
    try {
      expect(installer.uninstall).toThrow('HELPER_RUNNING')
    } finally {
      closeSync(fd)
    }
    const extra = join(app, 'Contents/Resources/unexpected')
    writeFileSync(extra, 'preserve')
    expect(installer.verify).toThrow('UNVERIFIED_HELPER')
    expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
    expect(readFileSync(extra, 'utf8')).toBe('preserve')
    unlinkSync(extra)
    const alias = join(home, 'alias')
    linkSync(bin, alias)
    expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
    unlinkSync(alias)
    const plist = join(app, 'Contents/Info.plist')
    const original = readFileSync(plist)
    writeFileSync(alias, original)
    unlinkSync(plist)
    symlinkSync(alias, plist)
    expect(installer.verify).toThrow('UNVERIFIED_HELPER')
    expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
    unlinkSync(plist)
    writeFileSync(plist, Buffer.alloc(original.length), { mode: 0o600 })
    expect(installer.install).toThrow('UNVERIFIED_HELPER')
    expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
    writeFileSync(plist, original)
    installer.uninstall()
    expect(installer.verify).toThrow('NOT_INSTALLED')
    expect(readdirSync(join(home, 'Applications'))).toEqual([])
    expect(readFileSync(alias)).toEqual(original)
  },
  15000,
)

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'operates only the paired sample through the installed application',
  async () => {
    const installer = macInstaller(verifyDebug(), temporaryHome())
    installer.install()
    const { withMacSession } = await import('../src/runtime/mac-session.js')
    const { consoleSession, demo } = await import('../src/runtime/mac-console.js')
    const result = await withMacSession(
      installer.verify(),
      { kind: 'sample' },
      AbortSignal.timeout(16000),
      async (act, id) => {
        const report = await demo(act, id)
        const lines: string[] = []
        const steps = ['use', 'fill', 'end', 'type', 'stop']
        await consoleSession(
          act,
          id,
          async () => {
            const next = steps.shift()
            const number = (part: string) => lines.findLast((line) => line.includes(part))?.split(' ')[0]
            if (next === 'use') return `use ${number('Sample A')}`
            if (next === 'stop' || !next) return 'stop'
            return `${next} ${number('AXTextArea')}${next === 'end' ? ' AGH 本机测试' : ' 你好'}`
          },
          (line) => {
            lines.push(line)
          },
        )
        expect(lines.filter((line) => line === '已确认操作结果。')).toHaveLength(2)
        expect(lines.some((line) => line.includes('请检查指令'))).toBe(true)
        expect(lines.join('')).not.toContain('你好')
        return report
      },
      (step) => console.info(step),
    )
    expect(result).toEqual({ windows: 2, text: 'confirmed', checkbox: 'confirmed', protectedDraft: true })
  },
  20000,
)

// Test the real local runtime, signed IPC and AX readback, without a model or a daemon.
// Never select an app on the user's behalf or derive a write target from a window title alone.
const notes = process.env.AGH_CUA_NOTES_WRITE === 'create-one' && !process.env.CI
it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'creates one isolated document and verifies its text through the signed helper',
  () => documentScenario(false),
  30000,
)
it.skipIf(!notes)(
  'creates one attended Notes document through the signed helper',
  { retry: 0, timeout: 125000 },
  () => documentScenario(true),
)

async function documentScenario(attended: boolean) {
  const { withMacSession } = await import('../src/runtime/mac-session.js')
  const installer = macInstaller(verifyDebug(), temporaryHome())
  installer.install()
  const marker = `AGH 电脑控制验收 ${randomUUID().slice(0, 8)}`
  await withMacSession(
    installer.verify(),
    attended
      ? {
          kind: 'local-user',
          showPairingCode: (code) => {
            console.info(`请核对本机选择器中的客户端 PID ${process.pid}，选择 com.apple.Notes。`)
            if (process.stderr.isTTY) process.stderr.write(`本次配对码 ${code}\n`)
          },
        }
      : { kind: 'sample' },
    AbortSignal.timeout(attended ? 120000 : 24000),

    async (act, appHandle, selected) => {
      const { inspect } = await import('../src/runtime/mac-console.js')
      const capture = (id: string) => inspect(act, appHandle, id)
      if (attended) expect(selected.bundleId).toBe('com.apple.Notes')
      const list = () => act({ method: 'listWindows', params: { appHandle } })
      const before = await list()
      expect(before).toHaveLength(attended ? 1 : 2)
      const source = attended ? before[0] : before.find((w) => w.title === 'Sample A')
      if (!source) throw Error('Missing source')
      const tree = await capture(source.windowId)
      const commands = tree.elements.filter(
        (e) =>
          e.enabled &&
          e.role === 'AXButton' &&
          (attended ? ['New Note', '新建备忘录', '新增備忘錄'] : ['New Document']).includes(e.label),
      )
      expect(commands).toHaveLength(1)
      if (attended) expect(tree.elements.filter((e) => e.role === 'AXTextArea' && e.hasValue)).toHaveLength(1)
      const created = await act({
        method: 'invoke',
        params: {
          appHandle,
          windowId: source.windowId,
          snapshotId: tree.snapshotId,
          elementId: commands[0].elementId,
        },
      })
      expect(created.dispatched).toBe(true)
      const after = await list()
      expect(after).toHaveLength(attended ? 1 : before.length + 1)
      const added = after.filter((w) => !before.some((old) => old.windowId === w.windowId))
      const destination = attended ? after[0] : added.length === 1 && added[0]
      if (!destination) throw Error('Ambiguous document')
      const blank = await capture(destination.windowId)
      const inputs = blank.elements.filter(
        (e) => e.role === 'AXTextArea' && e.enabled && e.hasValue === false && e.editable,
      )
      expect(inputs).toHaveLength(1)
      expect(
        await act({
          method: 'setValue',
          params: {
            appHandle,
            windowId: blank.windowId,
            snapshotId: blank.snapshotId,
            elementId: inputs[0].elementId,
            value: marker,
          },
        }),
      ).toMatchObject({ dispatched: true })
      const final = await list()
      expect(final).toHaveLength(after.length)
      const saved = attended ? final[0] : final.find((w) => w.windowId === blank.windowId)
      if (!saved) throw Error('Lost document')
      const proof = await capture(saved.windowId)
      expect(proof.elements.filter((e) => e.role === 'AXTextArea' && e.hasValue)).toHaveLength(1)
      if (!attended) {
        const other = final.find((w) => w.title === 'Sample B')
        if (!other) throw Error('Lost protected window')
        expect(
          (await capture(other.windowId)).elements.some((e) => e.role === 'AXTextArea' && e.hasValue),
        ).toBe(true)
      }
    },
    (step) => console.info(step),
  )
}
