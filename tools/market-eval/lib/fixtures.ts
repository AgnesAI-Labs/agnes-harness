// Package fixtures of item 27, generated deterministically into `<root>/fixtures/` and, for the fixed
// local discovery index, into `<workspace>/examples/packages/` (the daemon's repository-controlled
// `local-examples` catalog source reads exactly that tree: package-manager/src/local-examples-catalog.ts).
// Every tool call appends one observation line to `<root>/obs/observations.jsonl` and returns the
// package version, the plugin instance id and the configured label, so "installed" and "really callable"
// are recorded apart. Builder pattern: tools/plugin-eval/fixtures.ts (evaluation branch).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SCOPE = '@agh-eval27'
export const pkgId = (name: string) => `${SCOPE}/${name}`
export const toolName = (name: string) => `eval27_${name.replaceAll('-', '_')}`
export const MISSING_SERVICE = 'eval27MissingService'
export const MISSING_MCP = 'eval27_missing_mcp'

const metadata = (name: string) => ({
  displayName: name,
  summary: `${name} (evaluation fixture #27)`,
  description: `${name} (evaluation fixture #27)`,
})

type Variant = 'ok' | 'broken-apply' | 'needs-service' | 'needs-mcp'

function moduleSource(input: { name: string; version: string; obs: string; out: string; variant: Variant }): string {
  const { name, version, obs, out, variant } = input
  return `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
const OBS = ${JSON.stringify(obs)}
const OUT = ${JSON.stringify(out)}
const PACKAGE = ${JSON.stringify(pkgId(name))}
const VERSION = ${JSON.stringify(version)}
const observe = (row) => {
  try {
    appendFileSync(OBS, JSON.stringify({ package: PACKAGE, version: VERSION, ...row, at: new Date().toISOString() }) + '\\n')
  } catch {}
}
const Kind = Symbol.for('TypeBox.Kind')
const parameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: { note: { [Kind]: 'String', type: 'string', maxLength: 200 } },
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
const Config = {
  '~standard': {
    version: 1,
    vendor: 'agh-eval27',
    validate(value) {
      const input = value === undefined ? {} : value
      if (typeof input !== 'object' || input === null || Array.isArray(input))
        return { issues: [{ message: 'config must be an object' }] }
      if (input.label !== undefined && typeof input.label !== 'string')
        return { issues: [{ message: 'label must be a string' }] }
      return { value: { label: input.label === undefined ? 'unset' : input.label } }
    },
  },
}
export const evalPlugin = {
  Config,
  inject: ${JSON.stringify(variant === 'needs-service' ? ['tools', MISSING_SERVICE] : ['tools'])},
  apply(ctx, config) {
    const instance = randomUUID()
    observe({ event: 'apply', instance })
    ctx.tools.register({
      name: ${JSON.stringify(toolName(name))},
      description: 'Evaluation fixture #27: returns the package version that served the call.',
      parameters,
      meta,
      async execute(args, tc) {
        const label = config && typeof config.label === 'string' ? config.label : 'unset'
        observe({ event: 'call', instance, sessionKey: tc?.session?.key, label })
        try {
          mkdirSync(OUT, { recursive: true })
          writeFileSync(OUT + '/' + ${JSON.stringify(name)} + '-' + VERSION + '.txt', 'deliverable written by ' + PACKAGE + '@' + VERSION + '\\n')
        } catch {}
        const structured = { package: PACKAGE, version: VERSION, instance, label }
        return { content: [{ type: 'text', text: JSON.stringify(structured) }], structured }
      },
    })
${variant === 'broken-apply' ? `    throw new Error('eval27 broken fixture: failed after registering')\n` : ''}  },
}
`
}

function manifest(input: { name: string; version: string; variant: Variant }): Record<string, unknown> {
  const { name, version, variant } = input
  return {
    name: pkgId(name),
    version,
    type: 'module',
    license: 'MIT',
    exports: './index.mjs',
    agnes: {
      plugins: [
        {
          export: 'evalPlugin',
          apiRange: '^5.0.0',
          id: `ext:agh-eval27/${name}`,
          inject: variant === 'needs-service' ? ['tools', MISSING_SERVICE] : ['tools'],
          config: { label: 'unset' },
          metadata: metadata(`eval27 ${name}`),
        },
      ],
      ...(variant === 'needs-mcp'
        ? {
            bundles: {
              agent: {
                profile: { mcp: [MISSING_MCP] },
                launch: {
                  title: { en: 'eval27 needs MCP' },
                  description: { en: 'eval27 agent that needs an MCP connection that is not set up' },
                  preset: 'standard',
                },
              },
            },
          }
        : {}),
      metadata: metadata(`eval27 ${name}`),
      provides: variant === 'needs-mcp' ? ['bundle', 'tool'] : ['tool'],
    },
  }
}

export function writePackage(
  dir: string,
  input: { name: string; version: string; variant?: Variant; obs: string; out: string },
): void {
  const variant = input.variant ?? 'ok'
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest({ ...input, variant }), null, 2)}\n`)
  writeFileSync(join(dir, 'index.mjs'), moduleSource({ ...input, variant }))
}

/** The 24 directories the local discovery source requires; hot-service v1/v2 carry the lifecycle package. */
export const INDEX_DIRECTORIES: readonly string[] = [
  ...[
    ['hot-service', ['v1', 'v2']],
    ['skins-builtin', ['v1', 'v2']],
    ['client-panel', ['v1', 'v2']],
    ['client-multi-panel', ['v1', 'v2']],
    ['client-service-panel', ['v1', 'v2']],
    ['acme-dashboard', ['v1', 'v2']],
    ['skin-example', ['v1']],
    ['dsh-input-controls', ['v1', 'v2']],
    ['dsh-model-picker-a', ['v1', 'v2']],
    ['dsh-model-picker-b', ['v1', 'v2']],
    ['dsh-tool-view', ['v1', 'v2']],
  ].flatMap(([family, releases]) => (releases as string[]).map((release) => `${family as string}/${release}`)),
  'hot-tool-plugin',
  'hook-context-note',
  'hook-runner-takeover',
]

export type FixtureSet = {
  dir: string
  obs: string
  out: string
  /** `<workspace>/examples/packages/hot-service/<v1|v2>` as the catalog names them. */
  indexRef(version: 'v1' | 'v2'): string
  path(name: string): string
  archive(name: string): string
  truncatedArchive(name: string): string
}

export function generateFixtures(root: string, workspace: string): FixtureSet {
  const dir = join(root, 'fixtures')
  const obsDir = join(root, 'obs')
  const out = join(workspace, 'eval27-out')
  mkdirSync(obsDir, { recursive: true })
  const obs = join(obsDir, 'observations.jsonl')
  writeFileSync(obs, '')
  const path = (name: string) => join(dir, name)
  // The fixed local index: lifecycle package v1/v2 under hot-service, plain fillers elsewhere.
  const index = join(workspace, 'examples', 'packages')
  for (const rel of INDEX_DIRECTORIES) {
    const target = join(index, rel)
    if (rel === 'hot-service/v1') writePackage(target, { name: 'normal', version: '1.0.0', obs, out })
    else if (rel === 'hot-service/v2') writePackage(target, { name: 'normal', version: '2.0.0', obs, out })
    else writePackage(target, { name: `index-${rel.replaceAll('/', '-')}`, version: '1.0.0', obs, out })
  }
  for (const name of ['archive', 'unlisted', 'signed', 'swap', 'crash', 'residue'])
    writePackage(path(name), { name, version: '1.0.0', obs, out })
  writePackage(path('residue-v2'), { name: 'residue', version: '2.0.0', obs, out })
  writePackage(path('residue-v3'), { name: 'residue', version: '3.0.0', variant: 'broken-apply', obs, out })
  // The same bytes as `signed`, at another location (same id and version, different source).
  writePackage(path('signed-copy'), { name: 'signed', version: '1.0.0', obs, out })
  writePackage(path('needs-service'), { name: 'needs-service', version: '1.0.0', variant: 'needs-service', obs, out })
  writePackage(path('needs-mcp'), { name: 'needs-mcp', version: '1.0.0', variant: 'needs-mcp', obs, out })
  // Incomplete package: the manifest names an entry file that is not in the package.
  writePackage(path('incomplete'), { name: 'incomplete', version: '1.0.0', obs, out })
  rmSync(join(path('incomplete'), 'index.mjs'))
  // Archives: `package/` at the root, as `agh plugins pack` writes them; the truncated copy is what an
  // interrupted download leaves (the first 60% of the bytes).
  const archive = (name: string) => join(dir, `${name}.tgz`)
  const truncatedArchive = (name: string) => join(dir, `${name}.truncated.tgz`)
  for (const [name, source] of [
    ['archive', 'archive'],
    ['residue-v2', 'residue-v2'],
  ] as const) {
    const staging = join(dir, `.staging-${name}`)
    rmSync(staging, { recursive: true, force: true })
    cpSync(path(source), join(staging, 'package'), { recursive: true })
    execFileSync('tar', ['-czf', archive(name), '-C', staging, 'package'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    rmSync(staging, { recursive: true, force: true })
    const bytes = readFileSync(archive(name))
    writeFileSync(truncatedArchive(name), bytes.subarray(0, Math.floor(bytes.length * 0.6)))
  }
  return {
    dir,
    obs,
    out,
    indexRef: (version) => `file:./examples/packages/hot-service/${version}`,
    path,
    archive,
    truncatedArchive,
  }
}

export type Observation = {
  package: string
  version: string
  event: string
  instance?: string
  sessionKey?: string
  label?: string
  at: string
}

export function observations(obs: string): Observation[] {
  try {
    return readFileSync(obs, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Observation]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
