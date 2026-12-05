// Generates the 11 evaluation packages of plan 2.2 into `<root>/fixtures/`. Every package writes one
// observation line per apply and per call to `<root>/obs/observations.jsonl`, so the runner can tell
// which version served which session. The observation path is baked into the module (not a manifest
// `config` default): the packages then need no Config schema, and the path is per-root anyway.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Kind = 'tool' | 'memory' | 'event'
export type Version = 'v1' | 'v2' | 'v3'
export const KINDS: readonly Kind[] = ['tool', 'memory', 'event']
export const SEMVER: Record<Version, string> = { v1: '1.0.0', v2: '2.0.0', v3: '3.0.0' }
export const PACKAGE_ID: Record<Kind | 'needs-service' | 'needs-mcp', string> = {
  tool: '@agh-eval01/tool',
  memory: '@agh-eval01/memory',
  event: '@agh-eval01/event',
  'needs-service': '@agh-eval01/needs-service',
  'needs-mcp': '@agh-eval01/needs-mcp',
}
export const MEMORY_PROVIDER = 'eval01-memory'
export const TOOL_NAME = 'eval01_echo'

const metadata = (name: string) => ({
  displayName: name,
  summary: `${name} (evaluation fixture #01)`,
  description: `${name} (evaluation fixture #01)`,
})

/** The shared prelude: observation writer and instance id. No package dependency is imported. */
const prelude = (kind: string, version: string, obs: string) => `import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
const OBS = ${JSON.stringify(obs)}
const KIND = ${JSON.stringify(kind)}
const VERSION = ${JSON.stringify(version)}
const observe = (row) => {
  try {
    appendFileSync(OBS, JSON.stringify({ kind: KIND, version: VERSION, ...row, at: new Date().toISOString() }) + '\\n')
  } catch {}
}
`

const BROKEN = `  throw new Error('eval01 broken fixture: failed after registering')\n`

function toolModule(version: Version, obs: string): string {
  return `${prelude('tool', version, obs)}const Kind = Symbol.for('TypeBox.Kind')
const parameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: { sleepMs: { [Kind]: 'Integer', type: 'integer', minimum: 0, maximum: 60000 } },
  required: [],
  additionalProperties: false,
}
const meta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  deferLoading: false,
  requiresApproval: 'never',
}
export const evalTool = {
  inject: ['tools'],
  apply(ctx) {
    const instance = randomUUID()
    observe({ event: 'apply', instance })
    ctx.tools.register({
      name: ${JSON.stringify(TOOL_NAME)},
      description: 'Evaluation fixture: returns the plugin version that served the call.',
      parameters,
      meta,
      async execute(args, tc) {
        const sleepMs = typeof args?.sleepMs === 'number' ? args.sleepMs : 0
        observe({ event: 'call-start', instance, sessionKey: tc?.session?.key, turn: tc?.session?.turn, sleepMs })
        if (sleepMs > 0) await new Promise((done) => setTimeout(done, sleepMs))
        observe({ event: 'call', instance, sessionKey: tc?.session?.key, turn: tc?.session?.turn, sleepMs })
        const structured = { version: VERSION, instance }
        return { content: [{ type: 'text', text: JSON.stringify(structured) }], structured }
      },
    })
${version === 'v3' ? BROKEN : ''}  },
}
`
}

function memoryModule(version: Version, obs: string): string {
  return `${prelude('memory', version, obs)}import { memoryKind } from '@agnes/extension-api'
const PROVIDER_VERSION = ${JSON.stringify(SEMVER[version])}
export const evalMemory = {
  inject: ['providers'],
  apply(ctx) {
    const instance = randomUUID()
    observe({ event: 'apply', instance })
    ctx.providers.register(memoryKind, {
      id: ${JSON.stringify(MEMORY_PROVIDER)},
      version: PROVIDER_VERSION,
      open({ workspaceRoot, sessionKey }) {
        observe({ event: 'open', instance, sessionKey })
        const inspection = { provider: ${JSON.stringify(MEMORY_PROVIDER)}, version: PROVIDER_VERSION, files: [] }
        return {
          root: workspaceRoot + '/.eval01-memory',
          async snapshot(turn) {
            observe({ event: 'snapshot', instance, sessionKey, turn })
            return { revision: 'eval01-' + VERSION, content: 'eval01-memory ' + VERSION, omitted: false }
          },
          files(fallback) {
            return fallback
          },
          async inspect() {
            return inspection
          },
          async configure() {
            return inspection
          },
          async readFile() {
            throw new Error('eval01 memory has no files')
          },
          async editFile() {
            throw new Error('eval01 memory has no files')
          },
        }
      },
    })
${version === 'v3' ? BROKEN : ''}  },
}
`
}

function eventModule(version: Version, obs: string): string {
  return `${prelude('event', version, obs)}export const evalEvent = {
  inject: ['loopEvents'],
  apply(ctx) {
    const instance = randomUUID()
    observe({ event: 'apply', instance })
    ctx.loopEvents.on('turn_end', (payload, c) => {
      observe({ event: 'turn_end', instance, sessionKey: c?.session?.key, turn: payload?.turn })
    })
    ctx.loopEvents.on('after_tool_result', (_payload, c) => {
      observe({ event: 'after_tool_result', instance, sessionKey: c?.session?.key, turn: c?.session?.turn })
    })
${version === 'v3' ? BROKEN : ''}  },
}
`
}

function needsServiceModule(obs: string): string {
  return `${prelude('needs-service', 'v1', obs)}export const evalNeedsService = {
  inject: ['tools', 'eval01MissingService'],
  apply(ctx) {
    observe({ event: 'apply' })
    ctx.tools.register({
      name: 'eval01_needs_service',
      description: 'Evaluation fixture that needs a service nobody provides.',
      parameters: { [Symbol.for('TypeBox.Kind')]: 'Object', type: 'object', properties: {}, required: [] },
      async execute() {
        return { content: [{ type: 'text', text: 'unexpected' }] }
      },
    })
  },
}
`
}

function needsMcpModule(obs: string): string {
  return `${prelude('needs-mcp', 'v1', obs)}export const evalNeedsMcp = {
  inject: ['tools'],
  apply() {
    observe({ event: 'apply' })
  },
}
`
}

type Manifest = Record<string, unknown>
function manifest(
  id: string,
  version: string,
  exportName: string,
  inject: string[],
  extra: { externals?: boolean; bundles?: Record<string, unknown>; provides?: string[] },
): Manifest {
  const name = id.split('/')[1]!
  return {
    name: id,
    version,
    type: 'module',
    license: 'MIT',
    exports: './index.mjs',
    ...(extra.externals ? { peerDependencies: { '@agnes/extension-api': '*' } } : {}),
    agnes: {
      plugins: [
        {
          export: exportName,
          apiRange: '^5.0.0',
          id: `ext:agh-eval01/${name}`,
          inject,
          metadata: metadata(`eval01 ${name}`),
        },
      ],
      ...(extra.bundles ? { bundles: extra.bundles } : {}),
      ...(extra.externals ? { hostProvidedExternals: { '@agnes/extension-api': '^5.0.0' } } : {}),
      metadata: metadata(`eval01 ${name}`),
      ...(extra.provides ? { provides: extra.provides } : {}),
    },
  }
}

export type FixtureSet = {
  dir: string
  obs: string
  /** Absolute package directory for a kind and version, or a dependency fixture. */
  path(kind: Kind, version: Version): string
  needsService: string
  needsMcp: string
}

function write(dir: string, pkg: Manifest, source: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  writeFileSync(join(dir, 'index.mjs'), source)
}

/** Writes the 11 packages: 3 kinds × v1/v2/v3, plus needs-service and needs-mcp. */
export function generateFixtures(root: string): FixtureSet {
  const dir = join(root, 'fixtures')
  const obsDir = join(root, 'obs')
  mkdirSync(obsDir, { recursive: true })
  const obs = join(obsDir, 'observations.jsonl')
  writeFileSync(obs, '')
  const path = (kind: Kind, version: Version) => join(dir, `${kind}-${version}`)
  for (const version of ['v1', 'v2', 'v3'] as const) {
    write(
      path('tool', version),
      manifest(PACKAGE_ID.tool, SEMVER[version], 'evalTool', ['tools'], { provides: ['tool'] }),
      toolModule(version, obs),
    )
    write(
      path('memory', version),
      manifest(PACKAGE_ID.memory, SEMVER[version], 'evalMemory', ['providers'], {
        // `agnes.provides` has no memory or event kind (package-manager plugin-manifest.ts:302); omit it.
        externals: true,
      }),
      memoryModule(version, obs),
    )
    write(
      path('event', version),
      manifest(PACKAGE_ID.event, SEMVER[version], 'evalEvent', ['loopEvents'], {}),
      eventModule(version, obs),
    )
  }
  const needsService = join(dir, 'needs-service')
  write(
    needsService,
    manifest(PACKAGE_ID['needs-service'], '1.0.0', 'evalNeedsService', ['tools', 'eval01MissingService'], {
      provides: ['tool'],
    }),
    needsServiceModule(obs),
  )
  const needsMcp = join(dir, 'needs-mcp')
  write(
    needsMcp,
    manifest(PACKAGE_ID['needs-mcp'], '1.0.0', 'evalNeedsMcp', ['tools'], {
      provides: ['bundle', 'tool'],
      bundles: {
        agent: {
          profile: { mcp: ['eval01-missing-mcp'] },
          launch: {
            title: { en: 'eval01 needs MCP' },
            description: { en: 'eval01 agent that needs a missing MCP server' },
            preset: 'standard',
          },
        },
      },
    }),
    needsMcpModule(obs),
  )
  return { dir, obs, path, needsService, needsMcp }
}
