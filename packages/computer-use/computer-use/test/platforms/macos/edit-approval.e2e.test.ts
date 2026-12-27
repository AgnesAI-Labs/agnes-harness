import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { macControlStamp } from '@agnes/cua-macos'
import { macTarget, openMacChannel } from '@agnes/cua-macos/channel'
import { macInstaller } from '@agnes/cua-macos/install'
import { expect, it } from 'vitest'
import { verifyDebug } from '../../../../cua-macos/scripts/artifact.mjs'
import { session } from '../../fixtures/windows.js'

// Use real AX controls. Only the owner, existing app grant and approval UI are fixtures.
it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1').each(['app', 'step'] as const)(
  'reviews edits against the signed AppKit sample in %s mode',
  { retry: 0, timeout: 90000 },
  async (mode) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'agh-edit-'))
    const { device, review, prepare } = session(mode, { platform: 'darwin', backend: 'macos' })
    try {
      const installer = macInstaller(verifyDebug(), root, { home: root, profile: 'local-dev' })
      installer.install()
      const install = installer.verify()
      const stamp = macControlStamp(join(install.app, 'Contents/MacOS/AGH Computer Use'))
      device.owner = { ...device.owner, cancelEpoch: stamp.controlEpoch }
      device.epoch = stamp.controlEpoch
      device.target = macTarget(install, device.owner)
      device.selected = true
      const signal = AbortSignal.timeout(60000)
      const channel = await openMacChannel(
        { ...install, desktopControl: stamp },
        { kind: 'sample' },
        device.owner,
        signal,
        device.current,
        device.revision,
      )
      try {
        device.connection = channel.connection
        const app = await channel.operate(
          { method: 'getApp', params: { selector: 'selected' } },
          randomUUID(),
          randomUUID(),
          signal,
        )
        if (!('running' in app) || app.bundleId !== 'ai.agnes.computer-use.debug')
          throw Error('Unexpected target')
        device.identity = app.appHandle
        const { appHandle } = app
        const read = async (method: string, params: Record<string, string | boolean>) => {
          const r = await prepare(method, params)
          if (r.ready.kind !== 'read') throw Error(JSON.stringify(r.ready))
          return r.run()
        }
        const rows = await read('listWindows', { appHandle })
        if (!Array.isArray(rows)) throw Error('Missing windows')
        const window = rows.find(
          (row) => row && typeof row === 'object' && 'title' in row && row.title === 'Sample A',
        )
        if (
          !window ||
          typeof window !== 'object' ||
          !('windowId' in window) ||
          typeof window.windowId !== 'string'
        )
          throw Error('Missing sample')
        const target = { appHandle, windowId: window.windowId }
        async function observe() {
          const state = await read('getState', { ...target, details: true })
          if (
            !state ||
            typeof state !== 'object' ||
            !('tree' in state) ||
            typeof state.tree !== 'string' ||
            !('snapshotId' in state) ||
            typeof state.snapshotId !== 'string'
          )
            throw Error('Missing state')
          const editors = state.tree
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .filter((node) => node.role === 'AXTextArea')
          expect(editors).toHaveLength(1)
          return { snapshotId: state.snapshotId, editor: editors[0] }
        }
        const { snapshotId, editor } = await observe()
        let previous = snapshotId
        expect(editor.hasValue).toBe(false)
        for (const text of ['First', 'Second']) {
          const edit =
            text === 'First'
              ? await prepare(
                  'setValue',
                  { ...target, snapshotId, elementId: editor.elementId, value: text },
                  text,
                )
              : await prepare('typeText', { ...target, text }, text)
          expect(edit.ready).toMatchObject({
            kind: 'write',
            approval: mode === 'app' ? 'covered' : 'human_once',
          })
          if (mode === 'step') {
            await expect(edit.issue({ decisionId: undefined })).rejects.toThrow('STALE_REVIEW')
            const preview = await edit.present()
            expect(preview.displayed).toMatchObject({ content: text })
            preview.click()
            expect(await preview.verify()).toBe(true)
          } else expect(edit.ready).not.toHaveProperty('localPreview')
          const token = await edit.issue(mode === 'app' ? { decisionId: undefined } : {})
          expect(await review.invocation(token).invoke(edit.call.toolUseId, edit.op, signal)).toMatchObject({
            dispatched: true,
          })
          expect(() => review.invocation(token)).toThrow()
          const after = await observe()
          expect(after.editor.hasValue).toBe(true)
          expect(after.snapshotId).not.toBe(previous)
          previous = after.snapshotId
        }
      } finally {
        await review.close()
        await channel.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
