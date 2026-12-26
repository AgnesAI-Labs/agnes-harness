import { createHash } from 'node:crypto'
import { closeSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { privateDirectory } from '@agnes/host-extensions/profile/bundled-app'
import { lazyPluginStateDirectory } from '@agnes/host-extensions/profile/plugin-state'
import type { ProfileServiceCallParams } from '@agnes/protocol'
import { createPrivateFileSync } from '@agnes/system-node'
import type { CompanionSave } from '@agnes/web/companion-models'

// Keep user-entered credentials out of the effect journal. A retry of the same operation must
// present identical credentials, and may never overwrite an existing reference.
export function prepareCompanionSave(
  { dataDir, profile }: { dataDir: string; profile: string },
  integrity: string,
  operationId: string,
  settings: CompanionSave,
) {
  const created: string[] = []
  const discard = () => {
    for (const file of created) rmSync(file, { force: true })
  }
  const directory = lazyPluginStateDirectory(join(dataDir, 'companions'), profile, '@yuzigewmy/skypilot')
  function bind(purpose: 'live' | 'manual', target: string, apiKey?: string) {
    if (apiKey === undefined) return {}
    if (!apiKey) return { keyRef: '' }
    const contents = JSON.stringify({ purpose, target, apiKey })
    const keyRef = createHash('sha256')
      .update(JSON.stringify([profile, integrity, operationId, contents]))
      .digest('hex')
    const root = join(directory(), 'credentials')
    privateDirectory(root)
    const path = join(root, `${keyRef}.pending`)
    try {
      const fd = createPrivateFileSync(path)
      created.push(path)
      try {
        writeFileSync(fd, contents)
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || readFileSync(path, 'utf8') !== contents)
        throw error
    }
    return { keyRef }
  }
  const { apiKey: voiceKey, ...live } = settings.live
  const { apiKey: manualKey, ...manual } = settings.manual
  const liveTarget = live.provider ? `${live.provider}|${live.wsUrl}` : live.wsUrl
  try {
    const input: ProfileServiceCallParams['input'] = {
      revision: settings.revision,
      mode: settings.mode,
      reuse: settings.reuse,
      live: { ...live, ...bind('live', liveTarget, voiceKey) },
      manual: { ...manual, ...bind('manual', `${manual.provider}|${manual.baseUrl}`, manualKey) },
    }
    return { input, discard }
  } catch {
    discard()
    return undefined
  }
}
