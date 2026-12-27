import { windowsActionCatalog } from '@agnes/cua-windows'
import type { WindowsPayload } from '@agnes/cua-windows/install'
import { matchesWindowsCapabilities } from '@agnes/cua-windows/pair'
import { systemInputEnabled } from '../../runtime/feedback.js'
import { createDesktopMount } from '../../runtime/session.js'
import { type Command, type IO, runWindowsCommand } from './commands.js'
import { acquireWindowsPlatform } from './device.js'

export function windowsNativeAction(payload: WindowsPayload, profile: string, home: string) {
  return createDesktopMount(profile, {
    systemInput: () => systemInputEnabled(home),
    platform: 'win32',
    actionCatalog: windowsActionCatalog,
    afterHandoff: () => true,
    acquire: (scope, signal) => acquireWindowsPlatform(payload, home, undefined, scope, signal),
  })
}

type WithoutArchive<T> = T extends { archive: string } ? Omit<T, 'archive'> : never

export const windows = {
  targets: ['win32-x64'],
  provider: '@agnes/cua-windows',
  identity: 'authenticode',
  accepts: matchesWindowsCapabilities,
  load(artifact: WithoutArchive<WindowsPayload>, archive: string) {
    const payload = { ...artifact, archive }
    return {
      mount: (profile: string, home: string) => windowsNativeAction(payload, profile, home),
      async actions(..._args: unknown[]) {
        throw Error('UNSUPPORTED')
      },
      command: (command: Command, io: IO, json: boolean) => runWindowsCommand(command, payload, io, json),
    }
  },
}
