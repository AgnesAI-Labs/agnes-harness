import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { macActionCatalog } from '@agnes/cua-macos'
import type { MacPayload } from '@agnes/cua-macos/install'
import { matchesMacCapabilities } from '@agnes/cua-macos/pair'
import { actionConsole } from '../../diagnostics/actions.js'
import { connectLocal } from '../../diagnostics/local.js'
import { systemInputEnabled } from '../../runtime/feedback.js'
import type { HandoffViewer } from '../../runtime/handoff-control.js'
import { afterHandoff } from '../../runtime/handoff-store.js'
import { createDesktopMount } from '../../runtime/session.js'
import { desktopLocator } from './approval.js'
import { type Command, type IO, interactive, runMacCommand } from './commands.js'
import { acquireMacPlatform } from './device.js'

export function macNativeAction(
  payload: MacPayload,
  profile: string,
  home: string,
  viewer?: HandoffViewer | 'session',
) {
  return createDesktopMount(profile, {
    systemInput: () => systemInputEnabled(home),
    platform: 'darwin',
    actionCatalog: macActionCatalog,
    afterHandoff: (profile, id, seq) => afterHandoff(home, profile, id, seq),
    acquire: (scope, signal) => acquireMacPlatform(payload, home, viewer, scope, signal),
    ...(payload.channel !== 'release' &&
      payload.channel !== 'local' && {
        diagnostics: {
          select: () => ({
            local: process.env.AGH_DESKTOP_CHILD !== '1' && !existsSync(join(home, 'desktop-access.json')),
            sample: 'AGH Computer Use',
          }),
          open: ({ profile, identity, id, op, current, stop }, signal) =>
            connectLocal(payload, profile, home, identity.integrity, id, op, current, stop, signal),
        },
      }),
  })
}

type WithoutArchive<T> = T extends { archive: string } ? Omit<T, 'archive'> : never

export const macOS = {
  targets: ['darwin-arm64', 'darwin-x64'],
  provider: '@agnes/cua-macos',
  identity: 'apple',
  accepts: matchesMacCapabilities,
  load(artifact: WithoutArchive<MacPayload>, archive: string) {
    const payload = { ...artifact, archive }
    return {
      mount: (profile: string, home: string) => macNativeAction(payload, profile, home, 'session'),
      actions: (session: string, io: IO, json: boolean, integrity: string) =>
        runActions(payload, session, io, json, integrity),
      command: (command: Command, io: IO, json: boolean) => runMacCommand(command, payload, io, json),
    }
  },
}

async function runActions(payload: MacPayload, session: string, io: IO, json: boolean, integrity: string) {
  if (payload.channel === 'release' || payload.channel === 'local' || json) throw Error('DESKTOP_REQUIRED')
  const home = io.env?.AGH_HOME
  if (!home || !desktopLocator(home)) throw Error('DESKTOP_UNAVAILABLE')
  const abort = new AbortController()
  const stop = () => abort.abort()
  process.once('SIGTERM', stop)
  process.once('SIGHUP', stop)
  try {
    await interactive(io, abort, (ask) =>
      actionConsole(
        macNativeAction(payload, io.env?.AGNES_PROFILE || 'local-dev', home, 'session'),
        integrity,
        session,
        abort.signal,
        ask,
        (line) => io.stdout.write(`${line}\n`),
      ),
    )
    return 0
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGHUP', stop)
  }
}
