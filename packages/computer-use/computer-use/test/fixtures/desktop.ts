import { syntheticCall as call, syntheticDesktop } from '@agnes/cua-testkit'
import { assembleDesktop, type DesktopAssembly } from '../../src/runtime/index.js'
export function metadata() {
  const rows = new Map<string, unknown>()
  return {
    get: (k: string) => structuredClone(rows.get(k)),
    set: (k: string, v: unknown) => rows.set(k, structuredClone(v)),
    delete: (k: string) => rows.delete(k),
    entries: () => [...rows].map(([key, value]) => ({ key, value })),
    transaction: <T>(f: () => T) => f(),
  }
}
export function setup(overrides: Partial<DesktopAssembly> = {}) {
  const { state, ports, provider } = syntheticDesktop()
  const origin = {
    trustTier: 'third-party',
    packageId: '@agnes/computer-use',
    rowId: 'ext:agnes.computer-use/main',
    snapshotId: 'snapshot',
    mountIdentity: 'mount',
    rowRevision: 'rev',
    exportName: 'main',
    declaredProvides: [],
  } as const
  const view = {
    activation: 'published',
    incarnation: 'instance',
    epoch: 1,
    fingerprint: call.definitionFingerprint,
    generation: call.generation,
    session: call.session,
    lane: call.lane,
    actor: call.actor,
    profile: call.profile,
  }
  const publication = {
    ...origin,
    ...view,
    runtime: 'in-process',
    toolName: 'computer_use',
    canonicalSource: true,
    pairedDigest: true,
    releaseGrant: true,
    abi: 1,
    published: true,
    currentOwner: true,
    ready: true,
    enabled: true,
    desktopEligible: true,
    ambiguousShutdown: false,
    definitionCount: 1,
  }
  const cutover = {
    instanceId: view.incarnation,
    nativeOptIn: 'local-user',
    drain: {
      intake: 'fenced',
      inventory: 'complete',
      activeHosts: 0,
      activeExecutors: 0,
      inFlight: 0,
      reconciliation: 'complete',
    },
    legacy: 'absent',
    organization: 'all',
    native: 'all',
  } as const
  const assembly = assembleDesktop({
    cutover: () => cutover,
    origin,
    provider,
    ports,
    instanceId: view.incarnation,
    integrity: 'digest',
    generation: call.generation,
    target: {
      platform: 'darwin',
      arch: 'arm64',
      device: call.device,
      desktop: call.desktop,
      helperBuild: 'fixture',
      manifestDigest: '0'.repeat(64),
      protocol: 2,
    },
    status: () => ({
      enabled: true,
      runtime: 'ready',
      installation: {
        state: 'verified',
        revision: 1,
        installedBuild: 'fixture',
        activeLeases: 0,
        otherOwners: 0,
        inFlightWrites: 0,
        cleanup: 'clear',
      },
      permissions: [],
      controlEpoch: 1,
    }),
    publication: () => publication,
    bind: () => ({ call, view }),
    current: () => true,
    issue: async () => crypto.randomUUID(),
    summary: () => 'Submit synthetic draft',
    requestAccess: async () => false,
    ...overrides,
  })
  const id = {
    name: 'computer_use',
    toolUseId: call.toolUseId,
    session: call.session,
    lane: call.lane,
    actor: call.actor,
    org: 'test',
    policyHash: 'policy',
    generation: call.generation,
    definitionFingerprint: call.definitionFingerprint,
    imageInput: false,
  }
  return { origin, assembly, state, id, publication, view, cutover }
}
