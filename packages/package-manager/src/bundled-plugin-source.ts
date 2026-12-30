import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

declare const AGNES_PACKAGED_BUILTINS: boolean | undefined
export const BUNDLED_SKILL_HELPER_REF = 'file:./bundled-plugins/skill-helper'

export const BUNDLED_HELPERS = Object.freeze([
  {
    name: 'skill-helper',
    id: '@agnes/skill-helper',
    version: '0.3.2',
    license: 'MIT',
    ref: BUNDLED_SKILL_HELPER_REF,
  },
  {
    name: 'mcp-helper',
    id: '@agnes/mcp-helper',
    version: '0.1.2',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/mcp-helper',
  },
  {
    name: 'plugin-helper',
    id: '@agnes/plugin-helper',
    version: '0.2.63',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/plugin-helper',
  },
  ...['goal-ui', 'interaction-ui', 'navigation-ui', 'conversation-ui'].map((name) => ({
    name,
    id: `@agnes/${name}`,
    version: name === 'interaction-ui' ? '0.1.3' : name === 'goal-ui' ? '0.1.2' : '0.1.1',
    license: 'Apache-2.0',
    ref: `file:./bundled-plugins/${name}`,
    optionalUnderCeiling: true,
  })),
  {
    name: 'deliverables-ui',
    id: '@agnes/deliverables-ui',
    version: '0.1.10',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/deliverables-ui',
    optionalUnderCeiling: true,
  },
  {
    name: 'document-reader',
    id: '@agnes/document-reader',
    version: '0.1.5',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/document-reader',
  },
  {
    name: 'browser',
    id: '@agnes/browser',
    version: '0.1.26',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/browser',
    optionalUnderCeiling: true,
  },
])

type BundledPackage = {
  name: string
  id: string
  version: string
  license: string
  ref: string
  sourcePath: string
  /** Set when the entry is generated: the command that builds it in a development checkout. */
  build?: string
}

/** Shipped discovery choices; never auto-installed or enabled in profiles. */
export const OPTIONAL_BUNDLED_PACKAGES: readonly BundledPackage[] = Object.freeze([
  {
    name: 'computer-use',
    id: '@agnes/computer-use',
    version: '1.3.0',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/computer-use',
    sourcePath: 'package-manager/bundled-plugins/computer-use',
    build: 'pnpm --filter @agnes/package-manager build:computer-use-payload',
  },
  {
    name: 'jev-loop',
    id: '@agnes/jev-loop',
    version: '0.1.4',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/jev-loop',
    // index.mjs is generated from packages/loop-jev and is not committed.
    sourcePath: 'package-manager/bundled-plugins/jev-loop',
    build: 'pnpm --filter @agnes/package-manager build:jev-payload',
  },
  {
    name: 'judgment',
    id: '@agnes/judgment',
    version: '0.1.8',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/judgment',
    sourcePath: 'package-manager/bundled-plugins/judgment',
    build: 'pnpm --filter @agnes/package-manager build:judgment-payload',
  },
  {
    name: 'knowledge',
    id: '@agnes/knowledge',
    version: '0.1.0',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/knowledge',
    // index.mjs is generated from packages/knowledge and is not committed.
    sourcePath: 'package-manager/bundled-plugins/knowledge',
    build: 'pnpm --filter @agnes/package-manager build:knowledge-payload',
  },
])

/** Release-owned defaults; freshOnly additions never backfill an existing profile. */
export const DEFAULT_ENABLED_BUNDLED_PACKAGES: readonly (BundledPackage & {
  freshOnly: boolean
  optionalUnderCeiling: boolean
  removable: boolean
})[] = Object.freeze([
  ...BUNDLED_HELPERS.map((helper) => ({
    optionalUnderCeiling: false,
    removable: false,
    ...helper,
    sourcePath: `package-manager/bundled-plugins/${helper.name}`,
    freshOnly: false,
  })),
  {
    name: 'superagent',
    id: '@agnes/superagent',
    version: '0.2.9',
    // The payload is Apache-2.0; its NOTICE carries the MIT license of the ported code and of zod.
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/superagent',
    // index.mjs and the prompts, skills and locale folders are generated from packages/superagent.
    sourcePath: 'package-manager/bundled-plugins/superagent',
    build: 'pnpm --filter @agnes/package-manager build:superagent-payload',
    freshOnly: false,
    optionalUnderCeiling: true,
    removable: true,
  },
  {
    name: 'fusion-x',
    id: '@agnes/fusion-x',
    version: '0.1.21',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/fusion-x',
    // The entry and skills are generated from packages/fusion-x. Only new profiles get it;
    // existing profiles install it from the built-in catalogue. The fusion-x bundle itself is
    // never activated globally — sessions opt in per session with the bundle reference.
    sourcePath: 'package-manager/bundled-plugins/fusion-x',
    build: 'pnpm --filter @agnes/package-manager build:fusion-x-payload',
    freshOnly: true,
    optionalUnderCeiling: true,
    removable: true,
  },
])

/** Resolve reserved release payloads independently of the caller's workspace. */
export function bundledPluginSource(ref: string): { root: string; path: string } | undefined {
  const pkg = [...DEFAULT_ENABLED_BUNDLED_PACKAGES, ...OPTIONAL_BUNDLED_PACKAGES].find(
    (item) => item.ref === ref,
  )
  if (!pkg) return undefined
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const sea = process.getBuiltinModule('node:sea').isSea()
  const packaged = bundledPluginsRequireDigest()
  return {
    root: sea ? dirname(process.execPath) : packaged ? moduleDir : dirname(dirname(moduleDir)),
    path: packaged ? `bundled-plugins/${pkg.name}` : pkg.sourcePath,
  }
}

export function bundledPluginsRequireDigest(): boolean {
  return (
    process.getBuiltinModule('node:sea').isSea() ||
    (typeof AGNES_PACKAGED_BUILTINS !== 'undefined' && AGNES_PACKAGED_BUILTINS)
  )
}

/** Written beside the shipped payloads at build time: `{ [source.path]: hashDirectory(payload) }`. */
export const BUNDLED_PLUGIN_DIGESTS = 'bundled-plugin-digests.json'

/** The build-time digest of a shipped payload, or undefined (missing, unreadable, partial) so the
 * caller hashes the source itself. It ships with the payload and carries the trust of that code. */
export function bundledPluginDigest(source: { root: string; path: string }): string | undefined {
  try {
    const digests: unknown = JSON.parse(readFileSync(join(source.root, BUNDLED_PLUGIN_DIGESTS), 'utf8'))
    const digest =
      digests && typeof digests === 'object'
        ? Object.entries(digests).find(([path]) => path === source.path)?.[1]
        : undefined
    return typeof digest === 'string' && /^sha256-[a-f0-9]{64}$/.test(digest) ? digest : undefined
  } catch {
    return undefined
  }
}

/** Only this reserved identity is runtime-owned; ordinary file sources keep workspace semantics. */
export function bundledPluginSourceRoot(ref: string): string | undefined {
  if (
    ![...DEFAULT_ENABLED_BUNDLED_PACKAGES, ...OPTIONAL_BUNDLED_PACKAGES].some((helper) => helper.ref === ref)
  )
    return undefined
  if (process.getBuiltinModule('node:sea').isSea()) return dirname(process.execPath)
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  return typeof AGNES_PACKAGED_BUILTINS !== 'undefined' && AGNES_PACKAGED_BUILTINS
    ? moduleDir
    : dirname(moduleDir)
}

/** Reserved references name shipped examples, never an identically named workspace folder. */
export const BUNDLED_EXAMPLES = Object.freeze(
  [
    ...['dag-loop', 'react-loop'].map((name) => ({ family: 'loops', name })),
    ...['data-report', 'finance-reconcile', 'knowledge-qa', 'ops-runbook', 'support-triage'].map((name) => ({
      family: 'fde',
      name,
    })),
    ...['tool-panel', 'mcp-skills', 'dag-loop-adapter'].map((name) => ({ family: 'community', name })),
  ].map((example) => ({ ...example, ref: `file:./bundled-examples/${example.family}/${example.name}` })),
)

export function bundledExampleSource(ref: string): { root: string; path: string } | undefined {
  const example = BUNDLED_EXAMPLES.find((item) => item.ref === ref)
  if (!example) return undefined
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const sea = process.getBuiltinModule('node:sea').isSea()
  const packaged = sea || (typeof AGNES_PACKAGED_BUILTINS !== 'undefined' && AGNES_PACKAGED_BUILTINS)
  return {
    root: sea ? dirname(process.execPath) : packaged ? moduleDir : dirname(dirname(dirname(moduleDir))),
    path: `${packaged ? 'bundled-examples' : 'examples'}/${example.family}/${example.name}`,
  }
}
