import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

export type PresetDoc = Record<string, unknown> & { name: string; extends?: string }

/** Replaced with reviewed package assets by the CLI SEA build. */
declare const AGNES_CODE_PRESET_TEXTS: Readonly<Record<string, string>> | undefined

/**
 * Registration order, which is also the order the Profile template lists as its allowed presets.
 * Adding a recipe means adding its name here and shipping `presets/<name>.yaml`; the two are checked
 * against each other, so a name without a file fails rather than resolving to nothing.
 */
export const PRESET_NAMES = [
  'standard',
  'permission-read-only',
  'permission-workspace-write',
  'permission-full-access',
] as const
export type PresetName = (typeof PRESET_NAMES)[number]

function isPresetName(name: string): name is PresetName {
  return (PRESET_NAMES as readonly string[]).includes(name)
}

/**
 * Parses one recipe and checks that it declares the name it was filed under. A file that says
 * something else would otherwise be loadable under two names and win silently under the wrong one.
 */
export function parsePreset(text: string, name: string): PresetDoc {
  const doc = parse(text) as unknown
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc))
    throw new Error(`preset ${name}.yaml is not a mapping`)
  const asDoc = doc as PresetDoc
  if (asDoc.name !== name) throw new Error(`preset ${name}.yaml declares name=${String(asDoc.name)}`)
  return asDoc
}

export function loadPreset(name: string): PresetDoc {
  if (['read-only', 'workspace-write', 'full-access'].includes(name))
    throw new Error(
      `Retired permission-as-preset alias ${name}; use standard with an explicit permission and a new, empty AGH_HOME (clean home).`,
    )

  if (!isPresetName(name)) throw new Error(`unknown preset: ${name}`)
  const text =
    typeof AGNES_CODE_PRESET_TEXTS === 'undefined'
      ? readFileSync(join(PRESETS_DIR, `${name}.yaml`), 'utf8')
      : AGNES_CODE_PRESET_TEXTS[name]
  if (text === undefined) throw new Error(`unknown bundled preset: ${name}`)
  return parsePreset(text, name)
}

export function loadAllPresets(): Record<string, PresetDoc> {
  const out: Record<string, PresetDoc> = {}
  for (const n of PRESET_NAMES) out[n] = loadPreset(n)
  return out
}

/** Where this package's recipes live. */
export const PRESETS_DIR = fileURLToPath(new URL('../../presets/', import.meta.url))
