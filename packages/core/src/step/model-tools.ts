import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolDef } from '@agnes/extension-api'
import type { ModelRecord, Provider } from '@agnes/protocol'
import { validateAgainst } from '@agnes/protocol'
import { ModelRecord as ModelRecordSchema } from '@agnes/protocol/gen/model'
import type { RegisteredTool, RegistrySnapshot } from '../registry/tools.js'

export type ModelInput = readonly ('text' | 'image')[]

/** Resolve one exact validated model snapshot. Catalogue ambiguity exposes no capabilities. */
export function resolvedModelRecord(
  provider: Pick<Provider, 'models'>,
  target: { route: string; model: string },
): ModelRecord | undefined {
  try {
    const raw: unknown = provider.models()
    if (!Array.isArray(raw) || raw.length > 10_000) return undefined
    const matches: ModelRecord[] = []
    for (const value of raw) {
      const checked = validateAgainst<ModelRecord>(ModelRecordSchema, value)
      if (!checked.ok) return undefined
      if (checked.value.route === target.route && checked.value.id === target.model)
        matches.push(checked.value)
    }
    const selected = matches.length === 1 ? matches[0] : undefined
    return selected ? structuredClone(selected) : undefined
  } catch {
    return undefined
  }
}

/**
 * The first of `levels` this model can be asked for, by the rule the adapter's preflight applies: a
 * level needs a non-empty entry in the record's map, and a reasoning model that publishes no map
 * takes `off` only. Undefined for a model that does not reason, which is sent no level at all.
 */
export function supportedThinkingLevel<L extends string>(
  record: Pick<ModelRecord, 'reasoning' | 'thinkingLevelMap'> | undefined,
  levels: readonly L[],
): L | undefined {
  if (!record?.reasoning) return undefined
  const map = record.thinkingLevelMap as Record<string, string> | undefined
  if (!map) return levels.find((level) => level === 'off')
  return levels.find(
    (level) => Object.hasOwn(map, level) && typeof map[level] === 'string' && map[level]?.trim(),
  )
}

export function resolvedModelInput(
  provider: Pick<Provider, 'models'>,
  target: { route: string; model: string },
): ModelInput {
  return Object.freeze(resolvedModelRecord(provider, target)?.input ?? ['text'])
}

export function supportsComputerUse(input: ModelInput): boolean {
  return input.includes('text') && input.includes('image')
}

/**
 * The selected model's record, its input kinds (text only when the record is missing, duplicated or
 * malformed, so image use fails closed) and whether it may drive Computer Use.
 */
export function requestModelInput(
  provider: Pick<Provider, 'models'>,
  target: { route: string; model: string },
) {
  const inlineImageModel = resolvedModelRecord(provider, target)
  const modelInput: ModelInput = inlineImageModel?.input ?? ['text']
  return { inlineImageModel, modelInput, computerUseAllowed: supportsComputerUse(modelInput) }
}

export function modelAllowsTool(
  tool: { meta: Pick<ToolDef['meta'], 'requiresImageInput'> },
  computerUseAllowed: boolean,
): boolean {
  return tool.meta.requiresImageInput !== true || computerUseAllowed
}

/** Platform action targets stay executable internally but never enter model discovery or schemas. */
export function modelVisibleTool(tool: Pick<ToolDef, 'meta'>, computerUseAllowed: boolean): boolean {
  return tool.meta.modelVisible !== false && modelAllowsTool(tool, computerUseAllowed)
}

/** Filter model discovery and operation-owned renderers such as the code-mode SDK. */
export function toolsForModel(snapshot: RegistrySnapshot, computerUseAllowed: boolean): RegistrySnapshot {
  return narrowSnapshot(snapshot, (definition) => modelVisibleTool(definition, computerUseAllowed))
}

/** Project only the built-in shell's usage text. The shared registry, execution schema,
 * policy fingerprint and dispatcher stay untouched. Apply before the provider schema is hashed. */
export function directShellView(
  snapshot: RegistrySnapshot,
  sections: readonly string[] | undefined,
  names?: readonly string[],
): RegistrySnapshot {
  if (!sections?.includes('tools-direct') || (names && !names.includes('shell'))) return snapshot
  const shell = snapshot.byName.get('shell')
  if (
    shell?.source.trust !== 'builtin' ||
    shell.source.source !== 'agnes/tools-core' ||
    shell.packageIdentity !== '@agnes/base'
  )
    return snapshot
  // The text below names parameters of the standard shell. A shell registered with other parameters
  // (the lean one) describes itself, and this text would contradict its schema.
  const parameters = (shell.parameters as { properties?: Record<string, unknown> }).properties ?? {}
  if (!('timeoutToBackground' in parameters && 'timeoutMs' in parameters && 'persistent' in parameters))
    return snapshot
  const controls = ['job_output', 'job_list', 'job_kill'].filter((name) =>
    names ? names.includes(name) : snapshot.byName.has(name),
  )
  if (controls.length === 3) return snapshot
  const description = [
    'Run a command in the session shell. Long output may be truncated. Prefer foreground commands with timeoutToBackground:false. Set timeoutMs within the deployment limit. A foreground timeout stops the process group and returns exit code 124.',
    'Background commands and commands set to continue after a timeout may keep running. Foreground calls can reuse interpreter state. Use persistent:false for a fresh command.',
    controls.length ? `Available job controls: ${controls.join(', ')}.` : 'No job controls are offered.',
  ].join(' ')
  const projected = Object.freeze({ ...shell, description })
  const defs = Object.freeze(snapshot.defs.map((def) => (def.name === shell.name ? projected : def)))
  const byName = new Map(snapshot.byName).set(shell.name, projected)
  const hash = sha256Hex(
    canonicalJson(defs.map(({ name, description, parameters }) => ({ name, description, parameters }))),
  )
  return Object.freeze({ ...snapshot, defs, byName, hash })
}

/**
 * The turn catalog for a turn nobody attends: tools that need a person present are left out
 * entirely, so the model is neither offered them nor able to call them, and discovery cannot find
 * them. An attended turn keeps the snapshot as it is.
 */
export function toolsForAttendance(
  snapshot: RegistrySnapshot,
  unattended: boolean,
  clarification = false,
): RegistrySnapshot {
  return unattended
    ? narrowSnapshot(snapshot, (definition) => {
        if (definition.meta.requiresUser !== true) return true
        const registered = snapshot.byName.get(definition.name)
        return (
          clarification &&
          definition.name === 'ask_user_question' &&
          registered?.source.trust === 'builtin' &&
          registered.source.source === 'agnes/interaction' &&
          registered.packageIdentity === '@agnes/base'
        )
      })
    : snapshot
}

function narrowSnapshot(
  snapshot: RegistrySnapshot,
  keep: (definition: ToolDef) => boolean,
): RegistrySnapshot {
  const defs = Object.freeze(snapshot.defs.filter(keep))
  if (defs.length === snapshot.defs.length) return snapshot
  const byName = new Map<string, RegisteredTool>()
  for (const definition of defs) {
    const registered = snapshot.byName.get(definition.name)
    if (registered) byName.set(definition.name, registered)
  }
  const hash = sha256Hex(
    canonicalJson(defs.map((definition) => ({ name: definition.name, parameters: definition.parameters }))),
  )
  return Object.freeze({ defs, byName, hash, takenAtSeq: snapshot.takenAtSeq })
}

export function toolNamesForModel(
  names: readonly string[],
  snapshot: RegistrySnapshot,
  computerUseAllowed: boolean,
): string[] {
  return names.filter((name) => {
    const tool = snapshot.byName.get(name)
    return !tool || modelVisibleTool(tool, computerUseAllowed)
  })
}
