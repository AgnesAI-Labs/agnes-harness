import fs from 'node:fs'
import { arch, cpus, platform, totalmem } from 'node:os' // guards-allow-platform: filtered reference-host evidence is owned by this benchmark leaf.
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { HostCommands } from './host-command.js'
import {
  type CapturedHost,
  filterHostEvidence,
  HostSampling,
  type Power,
  parsePower,
  type RuntimeFacts,
  sameRuntimeInvocation,
} from './host-evidence-parse.js'
import { RuntimeIdentity } from './host-runtime.js'
import { ProbeOutput } from './probe-output.js'
import type { ReadIdentity } from './processes.js'

const original = { statSync: fs.statSync, realpathSync: fs.realpathSync }
/** Explicit start/sample/end only: no hardware command or timer runs at import/construction. */
export class HostEvidenceRun {
  private readonly writer: ProbeOutput
  private readonly commands: HostCommands
  private readonly runtime = new RuntimeIdentity()
  private readonly sampling = new HostSampling()
  private tick = 0
  private first: RuntimeFacts | undefined
  private firstProfile: string | undefined
  private lastProjection: ReturnType<typeof filterHostEvidence> | undefined
  private ended = false
  private started = false
  constructor(
    private readonly options: {
      directory: string
      ownedRoots: string[]
      pairSalt: string
      readIdentity: ReadIdentity
    },
  ) {
    if (
      !/^[a-f0-9]{32,64}$/.test(options.pairSalt) ||
      options.ownedRoots.length < 1 ||
      options.ownedRoots.length > 4
    )
      throw new Error('host-evidence-options')
    try {
      this.writer = new ProbeOutput(
        join(options.directory, 'host-evidence.jsonl'),
        process.pid,
        `host:${options.pairSalt}`,
        undefined,
        { maxRecordBytes: 2048, maxRecords: 128, maxBytes: 262144 },
      )
    } catch {
      throw new Error('host-evidence-admission')
    }
    this.commands = new HostCommands(options.readIdentity, options.directory)
  }
  private base(kind: string) {
    return {
      pid: process.pid,
      generation: `host:${this.options.pairSalt}`,
      kind,
      tick: this.tick++,
      lostRecords: 0,
    }
  }
  private fail(reason: string) {
    this.sampling.invalidate(reason)
  }
  private async command(exe: string, args: string[], input?: Uint8Array) {
    const r = await this.commands.run(exe, args, input)
    if (r.status !== 'captured' || !r.bytes) throw new Error('metadata-command-unavailable')
    return r.bytes
  }
  private async power(): Promise<Power | undefined> {
    const batt = await this.command('/usr/bin/pmset', ['-g', 'batt'])
    const custom = await this.command('/usr/bin/pmset', ['-g', 'custom'])
    return parsePower(batt.toString('utf8'), custom.toString('utf8'))
  }
  private async full() {
    const runtime = this.runtime.read(),
      models = cpus()
    const node = {
      platform: platform(),
      arch: arch(),
      model: models[0]?.model ?? 'unknown',
      logicalCpus: models.length,
      memoryBytes: totalmem(),
    }
    if (node.platform !== 'darwin') throw new Error('unsupported-platform')
    const osVersion = (await this.command('/usr/bin/sw_vers', ['-productVersion'])).toString('utf8')
    const osBuild = (await this.command('/usr/bin/sw_vers', ['-buildVersion'])).toString('utf8')
    const roots: CapturedHost['roots'] = [],
      cache = new Map<string, unknown>()
    for (const path of this.options.ownedRoots) {
      const owned = original.statSync(original.realpathSync(path))
      let mount: string | undefined
      for (const candidate of ['/System/Volumes/Data', '/'])
        try {
          if (original.statSync(candidate).dev === owned.dev) {
            mount = candidate
            break
          }
        } catch {
          /* Unknown mount is not guessed. */
        }
      if (!mount) {
        roots.push({ mapped: false, deviceKey: String(owned.dev), storage: null })
        continue
      }
      if (!cache.has(mount)) {
        const plist = await this.command('/usr/sbin/diskutil', ['info', '-plist', mount])
        const converted = await this.command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], plist)
        cache.set(mount, JSON.parse(converted.toString('utf8')) as unknown)
      }
      roots.push({ mapped: true, deviceKey: String(owned.dev), storage: cache.get(mount) })
    }
    const power = await this.power()
    return { runtime, node, osVersion, osBuild, roots, power } satisfies CapturedHost
  }
  private record(projection: unknown, kind = 'sample', privateRuntime?: RuntimeFacts) {
    const row = {
      ...this.base(kind),
      host: projection,
      ...(privateRuntime
        ? {
            runtime: {
              version: privateRuntime.version,
              execPath: privateRuntime.execPath,
              sha256: privateRuntime.sha256,
            },
          }
        : {}),
    }
    if (!this.writer.write(row)) this.fail('metadata-record-bound-or-io')
  }
  async start() {
    if (this.started || this.ended) {
      this.fail('metadata-phase')
      return this.status()
    }
    this.started = true
    try {
      const facts = await this.full()
      this.first = facts.runtime
      const projection = filterHostEvidence(facts, this.options.pairSalt)
      this.lastProjection = projection
      this.firstProfile = JSON.stringify({
        os: 'os' in projection ? projection.os : null,
        cpu: 'cpu' in projection ? projection.cpu : null,
        storage: 'storage' in projection ? projection.storage : null,
      })
      if (projection.qualification !== 'sampled-reference') this.fail('host-unqualified')
      this.sampling.observe(performance.now(), facts.power)
      this.record(projection, 'start', facts.runtime)
    } catch {
      this.fail('metadata-start-unavailable')
      this.record({ qualification: 'unverified' }, 'start')
    }
    return this.status()
  }
  async samplePower() {
    if (!this.started || this.ended) {
      this.fail('metadata-phase')
      return this.status()
    }
    const now = performance.now()
    if (!this.sampling.due(now)) return { ...this.status(), sampling: 'not-due' }
    try {
      const power = await this.power()
      this.sampling.observe(performance.now(), power)
      this.record({ power: power ?? null })
    } catch {
      this.fail('power-unavailable')
    }
    return this.status()
  }
  async end() {
    if (!this.started || this.ended) {
      this.fail('metadata-phase')
      return this.status()
    }
    try {
      const facts = await this.full(),
        projection = filterHostEvidence(facts, this.options.pairSalt)
      this.lastProjection = projection
      if (!this.first || !sameRuntimeInvocation(this.first, facts.runtime))
        this.fail('runtime-literal-transition')
      const profile = JSON.stringify({
        os: 'os' in projection ? projection.os : null,
        cpu: 'cpu' in projection ? projection.cpu : null,
        storage: 'storage' in projection ? projection.storage : null,
      })
      if (profile !== this.firstProfile) this.fail('host-storage-transition')
      if (projection.qualification !== 'sampled-reference') this.fail('host-unqualified')
      this.sampling.observe(performance.now(), facts.power)
      this.record(projection, 'sample', facts.runtime)
    } catch {
      this.fail('metadata-end-unavailable')
    }
    if (!(await this.commands.drain())) {
      this.fail('undrained-metadata-helper')
      return { ...this.status(), rawManifestPublished: false, pending: true }
    }
    this.ended = true
    const final = { ...this.base('final'), hostOutcome: this.sampling.status() }
    const published = this.writer.finish(final)
    if (!published) this.fail('metadata-seal-unavailable')
    return { ...this.status(), rawManifestPublished: published }
  }
  status() {
    return {
      scope: 'sampled-host-not-performance',
      ...this.sampling.status(),
      host: this.lastProjection ?? null,
    }
  }
}
export const createHostEvidenceRun = (options: ConstructorParameters<typeof HostEvidenceRun>[0]) =>
  new HostEvidenceRun(options)
