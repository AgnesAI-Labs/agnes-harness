import type { NativeDial } from '@agnes/cua/native-client'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import type { LaunchSpec, Provider } from '@agnes/cua-contract/ports'

const platform = 'linux'
const fields = ['platform', 'arch', 'device', 'desktop', 'helperBuild', 'manifestDigest', 'protocol'] as const

function validRef(value: unknown): boolean {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:+@-]{0,255}$/.test(value)
}

function validate(input: LaunchSpec): LaunchSpec {
  if (
    !input ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== fields.length ||
    fields.some(
      (key) =>
        !Object.hasOwn(input, key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key) ?? {}, 'value'),
    )
  ) {
    throw new Error('INVALID_LAUNCH_SPEC')
  }
  const spec = Object.freeze({ ...input })
  if (spec.platform !== platform || (spec.arch !== 'x64' && spec.arch !== 'arm64')) {
    throw new Error('UNSUPPORTED_PLATFORM')
  }
  if (
    spec.protocol !== nativeProtocol ||
    !validRef(spec.device) ||
    !validRef(spec.desktop) ||
    !validRef(spec.helperBuild) ||
    typeof spec.manifestDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(spec.manifestDigest)
  )
    throw new Error('INVALID_LAUNCH_SPEC')
  return spec
}

// Host injects a dialer bound to an authenticated installation. A digest in
// the request is an identifier only. Never derive a command or endpoint from it.
export function createProvider(dial?: NativeDial): Provider {
  return Object.freeze<Provider>({
    platform,
    async connect(input, signal) {
      signal.throwIfAborted()
      const spec = validate(input)
      if (typeof dial !== 'function') throw new Error('UNVERIFIED_HELPER')
      const connection = await dial(spec, signal)
      if (signal.aborted) {
        await connection.dispose()
        signal.throwIfAborted()
      }
      return connection
    },
  })
}
