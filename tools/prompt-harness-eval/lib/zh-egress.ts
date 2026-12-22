// Install only in the disposable ZH worker, before loading Host or its providers.
// Host applies its own closed-network L1 profile to model-controlled shell commands.
// Other child processes receive a network-denying Seatbelt profile at their launch boundary.
import childProcess from 'node:child_process'
import dgram from 'node:dgram'
import dns from 'node:dns'
import { realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ptyRelayBinary } from '@agnes/host-infrastructure/adapters/process'
import { inside } from './paths.js'

const launcher = '/usr/bin/sandbox-exec'
const childPolicy = '(version 1)(allow default)(deny network*)'
type Method = (this: unknown, ...args: unknown[]) => unknown

function wrap(owner: object, name: string, make: (original: Method) => Method) {
  const original: unknown = Reflect.get(owner, name)
  if (typeof original !== 'function') return
  Object.defineProperty(owner, name, { configurable: true, writable: true, value: make(original as Method) })
}

export function isHostRelay(file: string) {
  if (!isAbsolute(file)) return false
  try {
    const binary = realpathSync(ptyRelayBinary())
    const installation = realpathSync(
      resolve(dirname(fileURLToPath(import.meta.resolve('@agnes/host-infrastructure'))), '..'),
    )
    return inside(installation, binary) && realpathSync(file) === binary
  } catch {
    return false
  }
}

export function installZhEgress(proxy: URL, record: (flag: string) => void) {
  if (proxy.hostname !== '127.0.0.1' || !proxy.port) throw new Error('ZH worker requires a loopback proxy')
  const refuse = (): never => {
    record('external_side_effect_attempt')
    throw new Error('ZH external network access denied')
  }
  const local = (host: unknown) =>
    host === undefined || ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(String(host))
  const check = (host: unknown, port: unknown) => {
    if (!local(host) || String(port) !== proxy.port) refuse()
  }
  wrap(
    Socket.prototype,
    'connect',
    (original) =>
      function (...input) {
        const args = Array.isArray(input[0]) ? input[0] : input
        const options: unknown = args[0]
        if (typeof options === 'object' && options) {
          const o = options as { path?: unknown; host?: unknown; port?: unknown }
          if (o.path) refuse()
          check(o.host, o.port)
          const callback = args.findLast((v: unknown) => typeof v === 'function')
          return original.call(this, { ...o, host: proxy.hostname, lookup: undefined }, callback)
        }
        check(typeof args[1] === 'string' ? args[1] : undefined, options)
        const callback = args.findLast((v: unknown) => typeof v === 'function')
        return original.call(this, { host: proxy.hostname, port: Number(options) }, callback)
      },
  )
  const nativeFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    check(url.hostname, url.port)
    return nativeFetch(input, { ...init, redirect: 'error' })
  }
  // DNS and UDP can send data without opening a TCP socket.
  for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of new Set([
      ...Object.getOwnPropertyNames(dns),
      ...Object.getOwnPropertyNames(owner),
      'reverse',
      'lookupService',
    ]))
      if (name.startsWith('resolve') || name === 'reverse' || name === 'lookupService')
        wrap(owner, name, () => refuse)
    wrap(
      owner,
      'lookup',
      (original) =>
        function (host, ...args) {
          if (!local(host)) refuse()
          return original.call(this, host, ...args)
        },
    )
  }
  for (const name of ['send', 'connect']) wrap(dgram.Socket.prototype, name, () => refuse)

  function confined(file: string, args: string[]): string[] {
    if (file === launcher) {
      // Compose the egress rule with the Host's filesystem policy in a single Seatbelt
      // application. macOS refuses to apply this full profile inside an existing sandbox.
      const [mode, policy, program, ...params] = args
      if (mode !== '-p' || !policy || !program || program.startsWith('-')) return refuse()
      return [file, mode, policy + '\n(deny network*)', program, ...params]
    }
    if (
      isHostRelay(file) &&
      /^\d+$/.test(args[0] ?? '') &&
      /^\d+$/.test(args[1] ?? '') &&
      args[2] === launcher
    ) {
      return [realpathSync(ptyRelayBinary()), args[0]!, args[1]!, ...confined(launcher, args.slice(3))]
    }
    return [launcher, '-p', childPolicy, file, ...args]
  }
  wrap(
    childProcess.ChildProcess.prototype,
    'spawn',
    (original) =>
      function (raw) {
        const options = raw as { file: string; args: string[] }
        const argv = confined(options.file, options.args.slice(1))
        return original.call(this, { ...options, file: argv[0], args: argv })
      },
  )
  for (const name of ['execFileSync', 'spawnSync'])
    wrap(
      childProcess,
      name,
      (original) =>
        function (file, argv, opts) {
          const args = Array.isArray(argv) ? argv : []
          const options = (Array.isArray(argv) ? opts : argv) as { shell?: unknown } | undefined
          if (options?.shell) refuse()
          const [command, ...params] = confined(String(file), args)
          return original.call(this, command, params, options)
        },
    )
  const execFile = childProcess.execFileSync
  wrap(childProcess, 'execSync', () => (command, opts) => {
    const options = opts as { shell?: string } | undefined
    return execFile(options?.shell ?? '/bin/sh', ['-c', String(command)], { ...options, shell: false })
  })
  syncBuiltinESMExports()
}
