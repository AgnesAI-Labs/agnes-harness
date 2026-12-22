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

const DIRECT_CORE_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  [
    'read',
    'Read a file with line numbers (use offset/limit to page). Also reads artifact:// truncated outputs, local PNG/JPEG images (as vision input when supported; use max_edge to downscale), and session-file:// or session-image:// references.',
  ],
  [
    'write',
    'Create or overwrite a file with content. Read a nonempty existing file before overwriting it, or use edit. Set allowShrink:true only when intentionally shrinking a file by more than half.',
  ],
  [
    'edit',
    'Replace unique text in a file. Pass old_string/new_string for one edit, or edits:[{oldText,newText}] to apply multiple edits in sequence. Each search string must match exactly one location; include surrounding lines if needed.',
  ],
])

const DIRECT_JOB_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  [
    'job_output',
    'Read captured output and status of a background job by jobId. Pass waitMs (up to 300000) to wait without stopping it, and cursor for new output only.',
  ],
  ['job_list', "List this session's background shell jobs and their status."],
  ['job_kill', 'Stop a background shell job and its process group by jobId.'],
])

export function isBuiltinBaseTool(tool: RegisteredTool | undefined, source: string): tool is RegisteredTool {
  return (
    tool?.source.trust === 'builtin' &&
    tool.source.source === source &&
    tool.packageIdentity === '@agnes/base'
  )
}

function directShellDescription(controls: readonly string[]): string {
  if (controls.length === 3) {
    return [
      'Run a command in the session shell. Long output may be truncated. Set timeoutMs within the deployment limit; foreground timeouts stop the process group (exit 124) unless timeoutToBackground:true.',
      'Use background:true or timeoutToBackground:true for long jobs, and job_output/job_list/job_kill to monitor or stop them. Foreground calls can reuse interpreter state; use persistent:false for a fresh command.',
    ].join(' ')
  }
  return [
    'Run a command in the session shell. Long output may be truncated. Prefer foreground commands with timeoutToBackground:false. Set timeoutMs within the deployment limit. A foreground timeout stops the process group and returns exit code 124.',
    'Background commands and commands set to continue after a timeout may keep running. Foreground calls can reuse interpreter state. Use persistent:false for a fresh command.',
    controls.length ? `Available job controls: ${controls.join(', ')}.` : 'No job controls are offered.',
  ].join(' ')
}

/** Model-facing fields only. Approval, dispatch and replay still use the registered schema. */
export function shellWithoutApprovalText(tool: RegisteredTool | undefined): ToolDef['modelParameters'] {
  if (!isBuiltinBaseTool(tool, 'agnes/tools-core') || tool.name !== 'shell') return
  const schema = tool.modelParameters ?? tool.parameters
  if (!schema.properties?.description || schema.required?.includes('description')) return
  const { description: _approvalText, ...properties } = schema.properties
  return Object.freeze({ ...schema, properties: Object.freeze(properties) })
}

/** Project concise usage text for built-in direct tools. The shared registry, execution schema,
 * policy fingerprint and dispatcher stay untouched. Apply before the provider schema is hashed. */
export function directToolViews(
  snapshot: RegistrySnapshot,
  sections: readonly string[] | undefined,
  names?: readonly string[],
  shellParameters?: ToolDef['modelParameters'],
): RegistrySnapshot {
  if (!sections?.includes('tools-direct')) return snapshot
  const allowed = names ? new Set(names) : undefined
  const controls = ['job_output', 'job_list', 'job_kill'].filter(
    (name) => snapshot.byName.has(name) && (!allowed || allowed.has(name)),
  )
  let byName: Map<string, RegisteredTool> | undefined
  const projectedDefs = snapshot.defs.map((def) => {
    if (allowed && !allowed.has(def.name)) return def
    const registered = snapshot.byName.get(def.name)
    let description: string | undefined
    let modelParameters = def.modelParameters
    if (isBuiltinBaseTool(registered, 'agnes/tools-core')) {
      description =
        def.name === 'shell' ? directShellDescription(controls) : DIRECT_CORE_DESCRIPTIONS.get(def.name)
      if (def.name === 'shell' && shellParameters) modelParameters = shellParameters
    } else if (isBuiltinBaseTool(registered, 'agnes/jobs')) {
      description = DIRECT_JOB_DESCRIPTIONS.get(def.name)
    } else {
      return def
    }
    if (!description || (description === def.description && modelParameters === def.modelParameters))
      return def
    const projected: RegisteredTool = Object.freeze({
      ...registered,
      description,
      ...(modelParameters && { modelParameters }),
    })
    byName ??= new Map(snapshot.byName)
    byName.set(def.name, projected)
    return projected
  })
  if (!byName) return snapshot
  const defs = Object.freeze(projectedDefs)
  const hash = sha256Hex(
    canonicalJson(
      defs.map(({ name, description, parameters, modelParameters }) => ({
        name,
        description,
        parameters: modelParameters ?? parameters,
      })),
    ),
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
