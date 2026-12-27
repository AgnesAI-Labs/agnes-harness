import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import { createNativeDial, type NativeDial } from '@agnes/cua/native-client'
import type { LaunchSpec, Lease, MethodCall } from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import { packet } from '@agnes/cua-contract/wire'
import { windowsDevice, windowsExecutionCapabilities } from './capabilities.js'
import { type DesktopStamp, windowsControlStamp } from './control.js'
import { executable as executableName } from './files.js'

export interface WindowsInstallation {
  readonly desktopControl?: DesktopStamp
  readonly channel?: 'release'
  readonly capabilitySet: string
  readonly debugIdentity?: string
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

function canonicalPath(path: string) {
  try {
    return realpathSync(path)
  } catch {
    throw new Error('UNVERIFIED_HELPER')
  }
}

function samePath(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase()
}

function executable(install: WindowsInstallation, spec: LaunchSpec) {
  const release = install.channel === 'release'
  const bin = join(install.app, executableName)
  if (
    install.capabilitySet !== windowsExecutionCapabilities.capabilitySet ||
    (release ? install.debugIdentity !== undefined : !install.debugIdentity?.trim()) ||
    spec.protocol !== nativeProtocol ||
    spec.platform !== 'win32' ||
    spec.arch !== 'x64' ||
    spec.helperBuild !== install.helperBuild ||
    !install.helperBuild.endsWith(release ? '+release' : '+debug') ||
    spec.manifestDigest !== install.manifestDigest ||
    !samePath(canonicalPath(bin), resolve(bin))
  )
    throw new Error('UNVERIFIED_HELPER')
  let bytes: Buffer
  try {
    bytes = readFileSync(bin)
  } catch {
    throw new Error('UNVERIFIED_HELPER')
  }
  if (sha(bytes) !== install.executableSha256) throw new Error('UNVERIFIED_HELPER')
  return bin
}

export type DevelopmentTarget =
  | { kind: 'sample'; onExit?: () => void }
  | { kind: 'desktop'; onExit: () => void }
  | { kind: 'model'; onExit: () => void }
  | { kind: 'local-user'; onExit?: () => void }

export function windowsDevelopmentDial(
  install: WindowsInstallation,
  target: DevelopmentTarget = { kind: 'sample' },
): NativeDial {
  return async (spec, signal) => {
    signal.throwIfAborted()
    if (install.channel === 'release' && target.kind !== 'desktop') throw new Error('DESKTOP_REQUIRED')
    const bin = executable(install, spec)
    const desktopControl = install.desktopControl ?? windowsControlStamp(bin)
    const secret = randomBytes(32)
    const pipeName = `agh-cua-${randomBytes(16).toString('hex')}`
    const pipePath = `\\\\.\\pipe\\${pipeName}`
    let child: ReturnType<typeof spawn> | undefined
    let socket: Duplex | undefined
    let server: Server | undefined
    let listening = false
    let connected = false
    let closed = false
    let resolvePipe: ((socket: Duplex) => void) | undefined
    let rejectPipe: ((error: Error) => void) | undefined
    const pipeReady = new Promise<Duplex>((resolve, reject) => {
      resolvePipe = resolve
      rejectPipe = reject
    })
    void pipeReady.catch(() => {})
    function failPipe() {
      rejectPipe?.(new Error('CONTROL_LOST'))
      rejectPipe = undefined
      resolvePipe = undefined
    }
    function close() {
      if (closed) return
      closed = true
      secret.fill(0)
      failPipe()
      child?.stdin?.destroy()
      child?.stdout?.destroy()
      socket?.destroy()
      if (listening) {
        listening = false
        server?.close()
      }
      // Control EOF wakes the independent release lane. Killing a connected
      // helper here could strand a down event before its matching up.
      const running = child
      if (running && running.exitCode === null && running.signalCode === null) {
        if (!connected) running.kill()
        else {
          const timeout = setTimeout(() => {
            if (running.exitCode === null && running.signalCode === null) running.kill()
          }, 1500)
          timeout.unref()
          running.once('exit', () => clearTimeout(timeout))
        }
      }
    }
    try {
      server = createServer((accepted) => {
        if (closed || socket) {
          accepted.destroy()
          return
        }
        socket = accepted
        accepted.on('error', close)
        listening = false
        server?.close()
        resolvePipe?.(accepted)
        resolvePipe = undefined
        rejectPipe = undefined
      })
      await new Promise<void>((resolve, reject) => {
        const listener = server
        if (!listener) return reject(new Error('CONTROL_LOST'))
        if (signal.aborted) return reject(new Error('CONTROL_LOST'))
        const fail = () => reject(new Error('CONTROL_LOST'))
        signal.addEventListener('abort', fail, { once: true })
        listener.once('error', fail)
        listener.listen(pipePath, () => {
          signal.removeEventListener('abort', fail)
          listener.off('error', fail)
          listening = true
          if (closed) {
            listening = false
            listener.close()
            return
          }
          resolve()
        })
      })
      signal.throwIfAborted()
      const launched = spawn(bin, ['--launch', install.executableSha256, pipeName], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: {},
      })
      child = launched
      launched.once('error', close)
      launched.once('exit', close)
      if (target.onExit) launched.once('exit', target.onExit)
      const { stdin, stdout } = launched
      if (!stdin || !stdout) {
        close()
        throw new Error('CONTROL_LOST')
      }
      stdin.on('error', close)
      stdout.on('error', close)
      const abort = () => close()
      signal.addEventListener('abort', abort, { once: true })
      try {
        const control = await pipeReady
        signal.throwIfAborted()
        control.write(
          packet(
            Buffer.from(
              JSON.stringify({
                ...spec,
                desktopControl,
                contractSha256: install.contractSha256,
                secret: secret.toString('base64'),
              }),
            ),
          ),
        )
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
          device: windowsDevice(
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
            const permit = createHmac('sha256', secret).update(fields.join('\0')).digest('base64')
            return connection.operate(lease, { ...input, permit }, abort, view)
          },
        }
      } finally {
        signal.removeEventListener('abort', abort)
      }
    } catch (error) {
      close()
      throw error
    }
  }
}
