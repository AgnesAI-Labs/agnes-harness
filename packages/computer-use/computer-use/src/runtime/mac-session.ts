import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { digest } from '@agnes/cua'
import { type CuaOperation, type CuaResult, validateOperation } from '@agnes/cua/protocol'
import type { Call } from '@agnes/cua-contract'
import { type DesktopStamp, type DevelopmentTarget, macControlStamp } from '@agnes/cua-macos'
import { openMacChannel } from './mac-channel.js'
import { executable } from './mac-files.js'
import type { macInstaller } from './mac-install.js'

export type VerifiedMac = ReturnType<ReturnType<typeof macInstaller>['verify']>
const allowed = ['getApp', 'listWindows', 'getState', 'setValue', 'selectText', 'typeText', 'invoke'] as const
type LocalMethod = (typeof allowed)[number]
export type MacAction = <M extends LocalMethod>(
  op: Extract<CuaOperation, { method: M }>,
) => Promise<CuaResult<M>>

// A local user, a single paired process and one terminal. No model destination,
// durable grants, plugin origin, history, clipboard or synthetic system input.
export async function withMacSession<T>(
  install: VerifiedMac & { desktopControl?: DesktopStamp },
  target: DevelopmentTarget,
  signal: AbortSignal,
  body: (act: MacAction, appHandle: string, selected: CuaResult<'getApp'>) => Promise<T>,
  trace?: (step: string) => void,
) {
  const desktopControl = install.desktopControl ?? macControlStamp(join(install.app, executable))
  const owner: Call = {
    actor: `local-${userInfo().uid}`,
    profile: 'local-mac',
    generation: randomUUID(),
    device: 'mac',
    desktop: 'console',
    rootId: randomUUID(),
    session: randomUUID(),
    lane: 'local',
    toolUseId: randomUUID(),
    cancelEpoch: desktopControl.controlEpoch,
    definitionFingerprint: digest(allowed),
    permissionMode: 'step',
  }
  let live = true
  const channel = await openMacChannel(
    { ...install, desktopControl },
    target,
    owner,
    signal,
    () => live && !signal.aborted,
    () => 1,
  )
  try {
    // The private local picker (or the isolated sample) has already bound
    // exactly one process. No application catalog crosses this lease.
    const selector = 'selected'
    let appHandle: string | undefined
    const act: MacAction = async <M extends LocalMethod>(input: Extract<CuaOperation, { method: M }>) => {
      const op = validateOperation(input, 'text')
      if (
        !allowed.some((m) => m === op.method) ||
        (op.method === 'getApp' && op.params.selector !== selector) ||
        ('appHandle' in op.params && op.params.appHandle !== appHandle)
      )
        throw Error('DENIED')
      const start = performance.now()
      const value = await channel.operate(op, randomUUID(), randomUUID(), signal)
      trace?.(`${op.method} OK ${Math.round(performance.now() - start)}ms`)
      return value as CuaResult<M>
    }
    const selected = await act({ method: 'getApp', params: { selector } })
    if (!selected.running) throw Error('PAIRING_REQUIRED')
    appHandle = selected.appHandle
    return await body(act, appHandle, selected)
  } finally {
    live = false
    await channel.close()
  }
}
