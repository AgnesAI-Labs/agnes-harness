import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ObservabilityConfig,
  observabilityConfig,
  observabilityHome,
  readObservabilityConfig,
} from './config.js'
import type { ObservabilityProvider } from './contract.js'
import { createObservability } from './provider.js'

// Symbol registry survives module replacement; queues belong to a process/home, not a code fiber.
const key = Symbol.for('@agnes/observability/live-exporters/v1')
type Runtime = {
  provider: ReturnType<typeof createObservability>
  refs: number
  timer: ReturnType<typeof setInterval>
  config: string
  explicit: Partial<ObservabilityConfig>
  revision: number
  closing?: Promise<void>
}
const globals = globalThis as typeof globalThis & { [key]?: Map<string, Runtime> }
const runtimes = globals[key] ?? new Map<string, Runtime>()
globals[key] = runtimes

const maxSkippedOffPolls = 14
type OffSnapshot = {
  revision: number
  sdkOverride: string | undefined
  stamp: string | undefined
  skipped: number
}

async function configStamp(file: string): Promise<string | undefined> {
  try {
    const stat = await lstat(file, { bigint: true })
    if (!stat.isFile() || stat.ino === 0n || stat.mtimeNs <= 0n || stat.ctimeNs <= 0n) return undefined
    return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    return undefined
  }
}

/** Generation leases share session watermarks and in-flight delivery until the final lease closes. */
export function acquireObservability(
  home = observabilityHome(),
  explicit: Partial<ObservabilityConfig> = {},
): ObservabilityProvider {
  let runtime = runtimes.get(home)
  if (!runtime) {
    const config = observabilityConfig(explicit, { ...process.env, AGH_HOME: home })
    const file = join(home, 'observability.json')
    const provider = createObservability(config)
    let reading = false
    let off: OffSnapshot | undefined = config.enabled
      ? undefined
      : { revision: 0, sdkOverride: process.env.OTEL_SDK_DISABLED, stamp: undefined, skipped: 0 }
    runtime = {
      provider,
      refs: 0,
      config: JSON.stringify(config),
      explicit,
      revision: 0,
      timer: setInterval(async () => {
        const owner = runtime
        if (!owner || reading) return
        reading = true
        const revision = owner.revision
        const current = () => runtimes.get(home) === owner && owner.revision === revision
        const sdkOverride = process.env.OTEL_SDK_DISABLED
        // A disabled SDK can mask a file that has explicitly enabled capture.
        const canCacheOff = () =>
          sdkOverride !== 'true' &&
          sdkOverride !== '1' &&
          process.env.OTEL_SDK_DISABLED === sdkOverride &&
          Object.keys(owner.explicit).length === 0
        try {
          const previous = off?.revision === revision ? off : undefined
          const stamp = previous && canCacheOff() ? await configStamp(file) : undefined
          if (!current()) return
          if (
            previous &&
            stamp !== undefined &&
            previous.stamp === stamp &&
            previous.sdkOverride === sdkOverride &&
            previous.skipped < maxSkippedOffPolls &&
            canCacheOff()
          ) {
            previous.skipped++
            return
          }

          off = undefined
          const next = await readObservabilityConfig(home, owner.explicit),
            identity = JSON.stringify(next)
          if (!current()) return
          if (owner.config !== identity) {
            provider.configure(next)
            owner.config = identity
          }
          if (!next.enabled && canCacheOff()) {
            // Only remember an off read bracketed by matching path metadata. Replacements
            // during the read force the next poll to reopen, as does the periodic fallback.
            const stable = stamp !== undefined && (await configStamp(file)) === stamp
            if (current() && canCacheOff())
              off = { revision, sdkOverride, stamp: stable ? stamp : undefined, skipped: 0 }
          }
        } catch {
          if (!current()) return
          provider.configure({ enabled: false })
          owner.config = ''
          /* Invalid live configuration stops capture until a valid snapshot is available. */
        } finally {
          reading = false
        }
      }, 1000),
    }
    runtime.timer.unref()
    runtimes.set(home, runtime)
  } else if (Object.keys(explicit).length) {
    const next = observabilityConfig(explicit, { ...process.env, AGH_HOME: home })
    runtime.provider.configure(next)
    runtime.config = JSON.stringify(next)
    runtime.explicit = explicit
    runtime.revision = (runtime.revision ?? 0) + 1
  }
  const owner = runtime
  owner.refs++
  let disposed = false
  return {
    ...owner.provider,
    dispose() {
      if (disposed) return owner.closing ?? Promise.resolve()
      disposed = true
      if (--owner.refs > 0) return Promise.resolve()
      clearInterval(owner.timer)
      runtimes.delete(home)
      owner.closing = owner.provider.dispose()
      return owner.closing
    },
  }
}
export function exporterHealth(home = observabilityHome()) {
  return (
    runtimes.get(home)?.provider.health?.() ?? {
      status: 'disabled' as const,
      queued: 0,
      dropped: 0,
      failures: 0,
    }
  )
}

export function configureExporter(home: string, config: ObservabilityConfig): void {
  const runtime = runtimes.get(home)
  if (runtime) {
    runtime.provider.configure(config)
    runtime.explicit = {}
    runtime.config = JSON.stringify(config)
    runtime.revision = (runtime.revision ?? 0) + 1
  }
}
