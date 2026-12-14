import { readFileSync } from 'node:fs'
import {
  DEFAULT_LOOP,
  DEFAULT_PERSISTENCE_PROVIDER_ID,
  LOCAL_SANDBOX_PROVIDER_ID,
} from '@agnes/extension-api'
import { freezeData } from './integrity.js'

/** Release policy lives beside the bundled payload catalogue, never in kernel dispatch. */
export const RELEASE_PACKAGES = [
  '@agnes/base',
  '@agnes/code',
  '@agnes/enterprise',
  '@agnes/connector-db',
  '@agnes/connector-kb',
  '@agnes/ai',
] as const
export const RELEASE_PROFILE_NAMES = ['local-dev', 'enterprise'] as const
export const RELEASE_EXTENSION_IDS: ReadonlySet<string> = new Set([
  'agnes/tools-core',
  'agnes/jobs',
  'agnes/subagent',
  'agnes/privacy',
  'agnes/context-rules',
])
export const RELEASE_HOOK_RANKS: ReadonlyMap<string, number> = new Map(
  [...RELEASE_EXTENSION_IDS].map((id, index) => [`ext:${id}`, index]),
)
export const RELEASE_DEFAULTS = freezeData({
  extensionOwner: '@agnes/base',
  modelAdapterPackage: '@agnes/ai',
  modelAdapterCompanion: '@agnes/model-adapters',
  childProvider: 'in-process',
  loop: DEFAULT_LOOP,
  persistenceProvider: DEFAULT_PERSISTENCE_PROVIDER_ID,
  sandboxProvider: LOCAL_SANDBOX_PROVIDER_ID,
  systemPrompt: { provider: 'agnes.system-prompt', version: '1.0.0' },
  demo: { route: 'demo', api: 'scripted' },
})
export function isReleasePackage(pkg: {
  enabled: boolean
  trust: string
  source: string
  version: string
  integrity: string
}): boolean {
  return (
    pkg.enabled &&
    pkg.trust === 'builtin' &&
    pkg.source === 'builtin' &&
    pkg.integrity === `builtin:${pkg.version}`
  )
}
/** Replaced with reviewed assets by both CLI bundlers. */
declare const AGNES_PROFILE_TEMPLATE_TEXTS: Readonly<Record<string, string>> | undefined
export function readReleaseProfileTemplate(name: string): string | undefined {
  if (!(RELEASE_PROFILE_NAMES as readonly string[]).includes(name)) return undefined
  return typeof AGNES_PROFILE_TEMPLATE_TEXTS === 'undefined'
    ? readFileSync(new URL(`../templates/${name}.yaml`, import.meta.url), 'utf8')
    : AGNES_PROFILE_TEMPLATE_TEXTS[name]
}
