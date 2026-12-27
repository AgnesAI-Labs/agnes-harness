import { execFileSync, spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { createNativeDial, type NativeDial } from '@agnes/cua/native-client'
import type { LaunchSpec, Lease, MethodCall } from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import { packet } from '@agnes/cua-contract/wire'
import { macCapabilities, macDevice } from './capabilities.js'
import { type DesktopStamp, macControlStamp } from './control.js'
import { confirmPairing } from './pairing.js'

export interface MacInstallation {
  readonly desktopControl?: DesktopStamp
  readonly channel?: 'release' | 'local'
  readonly certificate?: string
  readonly capabilitySet: string
  readonly debugIdentity?: string
  readonly teamId?: string
  readonly app: string
  readonly executableSha256: string
  readonly contractSha256: string
  readonly manifestDigest: string
  readonly helperBuild: string
  grantCurrent(lease: Lease, revision: number): boolean
  consumeMethod(lease: Lease, operation: MethodCall): boolean
}

function sha(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex')
}
function executable(install: MacInstallation, spec: LaunchSpec) {
  const release = install.channel === 'release'
  const local = install.channel === 'local'
  const bin = join(install.app, 'Contents', 'MacOS', 'AGH Computer Use')
  if (
    install.capabilitySet !== macCapabilities.capabilitySet ||
    (local || release
      ? install.debugIdentity !== undefined
      : !install.debugIdentity || !/^[A-F0-9]{40}$/.test(install.debugIdentity)) ||
    spec.protocol !== nativeProtocol ||
    spec.platform !== 'darwin' ||
    spec.helperBuild !== install.helperBuild ||
    !install.helperBuild.endsWith(local ? '+local' : release ? '+release' : '+debug') ||
    (local && (!install.certificate || !/^[A-F0-9]{40}$/.test(install.certificate))) ||
    (release && (!install.teamId || !/^[A-Z0-9]{10}$/.test(install.teamId))) ||
    spec.manifestDigest !== install.manifestDigest ||
    realpathSync(bin) !== bin ||
    sha(readFileSync(bin)) !== install.executableSha256
  )
    throw new Error('UNVERIFIED_HELPER')
  execFileSync(
    '/usr/bin/codesign',
    [
      '--verify',
      '--strict',
      '--deep',
      '-R',
      local
        ? '=identifier "ai.agnes.computer-use.local" and certificate leaf = H"' + install.certificate + '"'
        : release
          ? `=anchor apple generic and identifier "ai.agnes.computer-use" and certificate leaf[subject.OU] = "${install.teamId}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`
          : `=identifier "ai.agnes.computer-use.debug" and certificate leaf = H"${install.debugIdentity}"`,
      install.app,
    ],
    { timeout: 3000, stdio: 'ignore' },
  )
  return bin
}

// Only a Desktop approval channel may start a release helper. Sample modes remain debug-only.
// The pairing secret travels in a private, one-use descriptor.
export type DevelopmentTarget =
  | { kind: 'sample'; review?: { socket: string; challenge: string }; onExit?: () => void }
  | {
      kind: 'desktop'
      readonly approvalExpiresAt?: number | undefined
      onExit: () => void
      onTargetLost?: () => void
      approve(pipe: Duplex, signal: AbortSignal): Promise<() => Promise<void>>
    }
  | { kind: 'model'; onExit: () => void }
  | { kind: 'local-user'; showPairingCode: (code: string) => void; onExit?: () => void }

export function macDevelopmentDial(
  install: MacInstallation,
  target: DevelopmentTarget = { kind: 'sample' },
): NativeDial {
  const interactive = target.kind !== 'sample'
  return async (spec, signal) => {
    signal.throwIfAborted()
    if (install.channel && target.kind !== 'desktop') throw new Error('DESKTOP_REQUIRED')
    const approvalExpiresAt = target.kind === 'desktop' ? target.approvalExpiresAt : undefined
    const bin = executable(install, spec)
    const desktopControl = install.desktopControl ?? macControlStamp(bin)
    const secret = randomBytes(32)
    const child = spawn(
      bin,
      [
        '--launch',
        target.kind === 'desktop'
          ? '--desktop-session'
          : target.kind === 'model'
            ? '--model-session'
            : interactive
              ? '--pair-session'
              : '--sample-session',
        install.executableSha256,
      ],
      {
        stdio: [
          'pipe',
          'pipe',
          'ignore',
          'pipe',
          'pipe',
          interactive ? 'pipe' : 'ignore',
          target.kind === 'desktop' ? 'pipe' : 'ignore',
        ],
        env: {},
      },
    )
    const { stdout, stdin } = child
    const control = child.stdio[3] as Duplex
    const bootstrap = child.stdio[4] as Duplex
    const confirmation = child.stdio.at(5) as Duplex | null | undefined
    const card = child.stdio.at(6) as Duplex | undefined
    let connected = false
    let closed = false
    function close() {
      if (closed) return
      closed = true
      secret.fill(0)
      stdin?.destroy()
      stdout?.destroy()
      confirmation?.destroy()
      card?.destroy()
      bootstrap?.destroy()
      control?.destroy()
      // Control EOF wakes the independent release lane. Killing a connected
      // helper here could strand a down event before its matching up.
      if (child.exitCode === null && child.signalCode === null) {
        if (!connected) child.kill()
        else {
          const timeout = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill()
          }, 1500)
          timeout.unref()
          child.once('exit', () => clearTimeout(timeout))
        }
      }
    }
    child.once('error', close)
    child.once('exit', close)
    if (target.onExit) child.once('exit', target.onExit)
    if (!stdin || !stdout || !control || !bootstrap) {
      close()
      throw new Error('CONTROL_LOST')
    }
    for (const channel of [stdin, stdout, control, bootstrap]) channel.on('error', close)
    try {
      bootstrap.end(
        packet(
          Buffer.from(
            JSON.stringify({
              ...spec,
              desktopControl,
              approvalExpiresAt,
              ...(target.kind === 'sample' && target.review ? { sampleReview: target.review } : {}),
              contractSha256: install.contractSha256,
              secret: secret.toString('base64'),
            }),
          ),
        ),
      )
      if (interactive) {
        if (!confirmation) throw new Error('CONTROL_LOST')
        try {
          if (target.kind === 'local-user') target.showPairingCode(sha(secret).slice(0, 8))
          if (target.kind === 'desktop' && !card) throw Error('CONTROL_LOST')
          card?.on('error', close)
          await confirmPairing(
            confirmation,
            signal,
            approvalExpiresAt,
            target.kind === 'desktop' && card ? (wait) => target.approve(card, wait) : undefined,
          )
        } finally {
          if (target.kind !== 'desktop' || !target.onTargetLost) confirmation.destroy()
        }
        if (target.kind === 'desktop' && target.onTargetLost) {
          // After pairing, EOF retires this binding only. It never confirms
          // helper exit or successful release on the separate control lane.
          if (confirmation.readableEnded || confirmation.destroyed) throw Error('CONTROL_LOST')
          confirmation.once('error', close)
          confirmation.once('end', target.onTargetLost)
        }
      }
      const connection = await createNativeDial(async () => ({
        verifiedPeer: spec,
        role: 'execution',
        pairingKey: Buffer.from(secret),
        contractSha256: install.contractSha256,
        work: {
          incoming: stdout,
          send(data) {
            if (!stdin.write(data)) throw new Error('BACKPRESSURE')
          },
        },
        control: {
          incoming: control,
          send(data) {
            if (!control.write(data)) throw new Error('BACKPRESSURE')
          },
        },
        grantCurrent: (lease, revision) => install.grantCurrent(lease, revision),
        close,
      }))(spec, signal)
      if (!connection.peer) {
        await connection.dispose()
        throw Error('UNVERIFIED_HELPER')
      }
      connected = true
      return {
        ...connection,
        device: macDevice(
          connection.peer,
          () => executable(install, spec),
          install.executableSha256,
          desktopControl,
          target.kind,
        ),
        async operate(lease, op, abort, view) {
          abort.throwIfAborted()
          const input = structuredClone(op)
          if (closed || install.consumeMethod(lease, structuredClone(input)) !== true) throw Error('DENIED')
          const fields = [
            'agh-method-v2',
            input.destination ?? 'client',
            lease.connection,
            lease.id,
            input.operationId,
            input.toolUseId,
            String(input.grantRevision),
            String(input.cancelEpoch),
            sha(input.request),
          ]
          if (input.stateBytes !== undefined) fields.push('stateBytes', String(input.stateBytes))
          if (input.allowReopen === true) fields.push('allowReopen', 'true')
          if (input.semanticHover === true) fields.push('semanticHover', 'true')
          if (input.menuPaste === true) fields.push('menuPaste', 'true')
          if (input.actionRef !== undefined && input.schemaRevision !== undefined)
            fields.push('actionRef', input.actionRef, 'schemaRevision', input.schemaRevision)
          // Bind the extra one-shot scope in the MAC, never in the wire payload.
          const { reopenFocus, fieldWrite } = input as MethodCall & {
            reopenFocus?: true
            fieldWrite?: string
          }
          if (fieldWrite) fields.push('fieldWrite', fieldWrite)
          if (input.allowReopen && reopenFocus === true) fields.push('reopenFocus', 'true')
          const permit = createHmac('sha256', secret).update(fields.join('\0')).digest('base64')
          return connection.operate(lease, { ...input, permit }, abort, view)
        },
      }
    } catch (e) {
      close()
      throw e
    }
  }
}
