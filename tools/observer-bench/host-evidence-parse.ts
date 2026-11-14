import { createHmac } from 'node:crypto'
import { basename, isAbsolute, relative } from 'node:path'
export type Power = { source: 'AC Power' | 'Battery Power'; lowPowerMode: 0 | 1 }
export type RuntimeFacts = { version: string; execPath: string; sha256: string; home: string }
export type CapturedHost = {
  node: { platform: string; arch: string; model: string; logicalCpus: number; memoryBytes: number }
  runtime: RuntimeFacts
  osVersion: string
  osBuild: string
  roots: Array<{ mapped: boolean; deviceKey: string; storage: unknown }>
  power: Power | undefined
}
export function parsePower(batt: string, custom: string): Power | undefined {
  if (Buffer.byteLength(batt) > 65536 || Buffer.byteLength(custom) > 65536) return undefined
  const source = batt
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^Now drawing from '(AC Power|Battery Power)'$/.test(s))
  if (source.length !== 1) return undefined
  const name = source[0]?.includes("'AC Power'") ? 'AC Power' : 'Battery Power'
  const modes = new Map<string, number>()
  let profile = ''
  for (const raw of custom.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === 'AC Power:' || line === 'Battery Power:') {
      profile = line.slice(0, -1)
      continue
    }
    if (/^lowpowermode\s+/.test(line)) {
      const match = /^lowpowermode\s+([01])$/.exec(line)
      if (!match || !profile || modes.has(profile)) return undefined
      modes.set(profile, Number(match[1]))
    }
  }
  const mode = modes.get(name)
  return mode === 0 || mode === 1 ? { source: name, lowPowerMode: mode } : undefined
}
export function sameRuntimeInvocation(a: RuntimeFacts, b: RuntimeFacts) {
  return a.execPath === b.execPath && a.version === b.version && a.sha256 === b.sha256
}
export function filterHostEvidence(facts: CapturedHost, salt: string) {
  const bad = () => ({
    qualification: 'unverified' as const,
    scope: 'sampled-host-only',
    gaps: ['malformed-host-evidence'],
  })
  try {
    if (!/^[a-f0-9]{32,64}$/.test(salt) || !facts || facts.roots.length < 1 || facts.roots.length > 4)
      return bad()
    const gaps: string[] = [],
      node = facts.node,
      runtime = facts.runtime
    const osVersion = facts.osVersion.trim(),
      osBuild = facts.osBuild.trim()
    if (!/^\d{1,2}\.\d{1,2}\.\d{1,2}$/.test(osVersion) || !/^[0-9A-Z]{4,12}$/.test(osBuild)) return bad()
    const model = /^Apple M[1-9][0-9]?(?: (?:Pro|Max|Ultra))?$/.test(node.model) ? node.model : 'unknown'
    const runtimeValid =
      /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(runtime.version) &&
      isAbsolute(runtime.execPath) &&
      runtime.execPath.length <= 16384 &&
      /^[a-f0-9]{64}$/.test(runtime.sha256) &&
      isAbsolute(runtime.home)
    if (!runtimeValid) return bad()
    const name = basename(runtime.execPath),
      rel = relative(runtime.home, runtime.execPath)
    if (name !== 'node' && name !== 'node.exe') return bad()
    const display =
      rel && !rel.startsWith('..') && !isAbsolute(rel) ? `<USER_HOME>/…/${name}` : `<EXECUTABLE>/${name}`
    const digest = (s: string) => createHmac('sha256', salt).update(s).digest('hex')
    if (
      node.platform !== 'darwin' ||
      node.arch !== 'arm64' ||
      model !== 'Apple M4' ||
      node.logicalCpus !== 10 ||
      node.memoryBytes !== 17179869184 ||
      osVersion !== '15.6.1' ||
      osBuild !== '24G90' ||
      runtime.version !== 'v24.20.0'
    )
      gaps.push('reference-platform-runtime-mismatch')
    const storage = facts.roots.map((root, index) => {
      if (
        !root.mapped ||
        !root.storage ||
        typeof root.storage !== 'object' ||
        Array.isArray(root.storage) ||
        !/^[0-9]{1,24}$/.test(root.deviceKey)
      ) {
        gaps.push('root-storage-mapping')
        return { root: index, status: 'unverified' }
      }
      const s = root.storage as Record<string, unknown>
      if (
        typeof s.DeviceIdentifier !== 'string' ||
        !/^disk[0-9]+(?:s[0-9]+)*$/.test(s.DeviceIdentifier) ||
        s.DeviceIdentifier.length > 32 ||
        !['apfs', 'hfs'].includes(String(s.FilesystemType)) ||
        typeof s.Internal !== 'boolean' ||
        typeof s.SolidState !== 'boolean' ||
        !['Apple Fabric', 'PCI-Express', 'SATA', 'USB'].includes(String(s.BusProtocol)) ||
        !['Verified', 'Not Supported'].includes(String(s.SMARTStatus))
      ) {
        gaps.push('unknown-storage-fields')
        return { root: index, status: 'unverified' }
      }
      if (!s.Internal || !s.SolidState) gaps.push('reference-storage-mismatch')
      return {
        root: index,
        status: 'observed',
        filesystem: s.FilesystemType as string,
        internal: s.Internal,
        solidState: s.SolidState,
        bus: s.BusProtocol as string,
        smart: s.SMARTStatus as string,
        volumeIdentity: digest(`${root.deviceKey}:${s.DeviceIdentifier}`),
      }
    })
    const power =
      facts.power &&
      ['AC Power', 'Battery Power'].includes(facts.power.source) &&
      (facts.power.lowPowerMode === 0 || facts.power.lowPowerMode === 1)
        ? { source: facts.power.source, lowPowerMode: facts.power.lowPowerMode }
        : undefined
    if (power?.source !== 'AC Power' || power.lowPowerMode !== 0) gaps.push('power-unqualified')
    return {
      qualification: gaps.length ? ('unverified' as const) : ('sampled-reference' as const),
      scope: 'sampled-host-only',
      os: {
        version: osVersion,
        build: osBuild,
        platform: node.platform === 'darwin' ? 'darwin' : 'unsupported',
        arch: node.arch === 'arm64' ? 'arm64' : 'unsupported',
      },
      cpu: {
        model,
        logicalCpus: Number.isSafeInteger(node.logicalCpus) ? node.logicalCpus : null,
        memoryBytes: Number.isSafeInteger(node.memoryBytes) ? node.memoryBytes : null,
      },
      runtime: {
        version: runtime.version,
        execPath: display,
        basename: name,
        sha256: runtime.sha256,
        pathIdentity: digest(runtime.execPath),
      },
      storage,
      power: power ?? null,
      gaps,
    }
  } catch {
    return bad()
  }
}
export class HostSampling {
  private last: number | undefined
  private signature: string | undefined
  private count = 0
  private readonly gaps = new Set<string>()
  due(now: number) {
    return this.last === undefined || now - this.last >= 30000
  }
  observe(now: number, power: Power | undefined) {
    if (
      !Number.isFinite(now) ||
      now < 0 ||
      (this.last !== undefined && (now < this.last || now - this.last > 32000))
    )
      this.gaps.add('power-time-gap')
    if (++this.count > 128) this.gaps.add('metadata-record-bound')
    const signature = power ? `${power.source}:${power.lowPowerMode}` : undefined
    if (power?.source !== 'AC Power' || power.lowPowerMode !== 0) this.gaps.add('power-unqualified')
    if (this.signature !== undefined && signature !== this.signature) this.gaps.add('power-transition')
    this.signature = signature
    this.last = now
    return this.gaps.size === 0
  }
  invalidate(reason: string) {
    if (this.gaps.size < 16) this.gaps.add(reason)
    else this.gaps.add('metadata-gap-bound')
  }
  status() {
    return {
      qualification: this.gaps.size || this.count === 0 ? 'unverified' : 'sampled-reference',
      continuousPower: 'unverified',
      samples: this.count,
      gaps: this.count ? [...this.gaps] : [...this.gaps, 'missing-power-observation'],
    }
  }
}
