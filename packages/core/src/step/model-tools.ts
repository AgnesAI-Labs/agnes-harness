import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { PresetView } from '@agnes/core-common/step/preset'
import type { ToolDef } from '@agnes/extension-api'
import type { ModelRecord, Provider } from '@agnes/protocol'
import { validateAgainst } from '@agnes/protocol'
import { ModelRecord as ModelRecordSchema } from '@agnes/protocol/gen/model'
import type { RegisteredTool, RegistrySnapshot } from '../registry/tools.js'
import { diagnoseToolArguments, type ToolArgumentDiagnostic } from './tool-args.js'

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
  const visible = narrowSnapshot(snapshot, (definition) => modelVisibleTool(definition, computerUseAllowed))
  const edit = visible.byName.get('edit')
  if (!edit || !takesFurtherNames(edit)) return visible
  const { modelParameters: parameters, ...rest } = edit
  const shown = Object.freeze({ ...rest, parameters })
  const defs = Object.freeze(visible.defs.map((def) => (def.name === edit.name ? shown : def)))
  return Object.freeze({ ...visible, defs, byName: new Map(visible.byName).set(edit.name, shown) })
}

/**
 * The built-in `edit` also takes the names other tools give its two texts. Only calls are checked
 * against those: every listing, and the answer to a wrong call, names the documented ones.
 */
const takesFurtherNames = (
  tool: RegisteredTool,
): tool is RegisteredTool & Required<Pick<ToolDef, 'modelParameters'>> =>
  tool.name === 'edit' &&
  tool.modelParameters !== undefined &&
  tool.source.trust === 'builtin' &&
  tool.source.source === 'agnes/tools-core' &&
  tool.packageIdentity === '@agnes/base'

/** What is wrong with the arguments of a call, in the names the model was shown. */
export function diagnoseCall(tool: RegisteredTool, args: unknown): ToolArgumentDiagnostic | undefined {
  const diagnostic = diagnoseToolArguments(tool.parameters, args)
  if (!diagnostic || !takesFurtherNames(tool)) return diagnostic
  return diagnoseToolArguments(tool.modelParameters, args) ?? diagnostic
}

const JOB_CONTROLS = ['job_output', 'job_list', 'job_kill']

/** Short usage text for the built-in tools of a fixed tool list, by owning extension. */
const DIRECT_DESCRIPTIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'agnes/tools-core': {
    read: 'Read a file with line numbers (use offset/limit to page). Also reads artifact:// truncated outputs, local single-frame PNG/JPEG/WebP/GIF images (as vision input when supported; use max_edge to downscale), and session-file:// or session-image:// references.',
    write:
      'Create or overwrite a file with content. Read a nonempty existing file before overwriting it, or use edit. Set allowShrink:true only when intentionally shrinking a file by more than half.',
    edit: 'Replace unique text in a file. Pass old_string/new_string for one edit, or edits:[{oldText,newText}] to apply multiple edits in sequence. Each search string must match exactly one location; include surrounding lines if needed.',
  },
  'agnes/jobs': {
    job_output:
      'Read captured output and status of a background job by jobId. Pass waitMs (up to 300000) to wait without stopping it, and cursor for new output only.',
    job_list: "List this session's jobs and status. Set includeHistory:true for all retained jobs.",
    job_kill: 'Stop a background shell job and its process group by jobId.',
  },
}

/** The shell's text names only the job controls that are offered with it. */
function directShellDescription(controls: readonly string[]): string {
  return controls.length === JOB_CONTROLS.length
    ? [
        'Run a command in the session shell. Long output may be truncated. Set timeoutMs within the deployment limit; foreground timeouts stop the process group (exit 124) unless timeoutToBackground:true.',
        'Use background:true or timeoutToBackground:true for long jobs, and job_output/job_list/job_kill to monitor or stop them. Foreground calls can reuse interpreter state; use persistent:false for a fresh command.',
      ].join(' ')
    : [
        'Run a command in the session shell. Long output may be truncated. Prefer foreground commands with timeoutToBackground:false. Set timeoutMs within the deployment limit. A foreground timeout stops the process group and returns exit code 124.',
        'Background commands and commands set to continue after a timeout may keep running. Foreground calls can reuse interpreter state. Use persistent:false for a fresh command.',
        controls.length ? `Available job controls: ${controls.join(', ')}.` : 'No job controls are offered.',
      ].join(' ')
}

/** The usage text of `edit` under a preset that asks for related changes to be made together. */
const GROUPED_EDIT_DESCRIPTION =
  'Replace unique text in the current file. Exact matches take priority, then whole lines with whitespace or common indentation differences. Use edits with oldText/newText, or old_string/new_string for a single replacement. Put several edits to one file in one call. Edits apply in sequence to the intermediate content: a later edit sees earlier replacements. Combine repeated changes to the same region where possible. Each oldText must identify one location; include enough surrounding lines to make it unique. Build large generated files incrementally: aim for at most 8 KiB of new content per call, preserve the rest of the file, and split larger additions across multiple calls.'

/**
 * The model's view of the built-in tools under the session's preset: short descriptions where it
 * lists the tools-direct section, else the grouped text of `edit` where it sets `logical_changes`.
 * Read from the preset for each request, so a session that switches preset gets the other text next.
 * Only the text changes; calls, approvals and argument checks use the registration. `disclosed` is
 * what a request offers, when that is less than the snapshot.
 */
export function presetToolViews(
  snapshot: RegistrySnapshot,
  preset: Pick<PresetView, 'model' | 'tools'>,
  disclosed?: readonly string[],
): RegistrySnapshot {
  const direct = preset.model.promptSections?.includes('tools-direct') === true
  if (!direct && !preset.tools.logicalChanges) return snapshot
  const controls = JOB_CONTROLS.filter((name) =>
    disclosed ? disclosed.includes(name) : snapshot.byName.has(name),
  )
  const descriptionOf = (name: string, source: string): string | undefined => {
    if (!direct)
      return name === 'edit' && source === 'agnes/tools-core' ? GROUPED_EDIT_DESCRIPTION : undefined
    return name === 'shell' && source === 'agnes/tools-core'
      ? directShellDescription(controls)
      : DIRECT_DESCRIPTIONS[source]?.[name]
  }
  const byName = new Map(snapshot.byName)
  for (const [name, tool] of snapshot.byName) {
    if (tool.source.trust !== 'builtin' || tool.packageIdentity !== '@agnes/base') continue
    const description = descriptionOf(name, tool.source.source)
    if (description) byName.set(name, Object.freeze({ ...tool, description }))
  }
  const defs = Object.freeze(snapshot.defs.map((def) => byName.get(def.name) ?? def))
  if (defs.every((def, i) => def === snapshot.defs[i])) return snapshot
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
        if (snapshot.byName.get(definition.name)?.executionDomain === 'host-native-action') return false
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

/**
 * The catalog with the built-in shell shown without its optional `description`, the text a person
 * reads when deciding an approval. The registered schema still takes it, so a call that has one runs.
 */
export function shellWithoutDescription(snapshot: RegistrySnapshot): RegistrySnapshot {
  const shell = snapshot.byName.get('shell')
  const schema = shell?.modelParameters ?? shell?.parameters
  if (
    shell?.source.trust !== 'builtin' ||
    shell.source.source !== 'agnes/tools-core' ||
    shell.packageIdentity !== '@agnes/base' ||
    !schema?.properties?.description ||
    schema.required?.includes('description')
  )
    return snapshot
  const { description: _approvalText, ...properties } = schema.properties
  const shown: RegisteredTool = Object.freeze({
    ...shell,
    modelParameters: Object.freeze({ ...schema, properties: Object.freeze(properties) }),
  })
  const defs = Object.freeze(snapshot.defs.map((def) => (def.name === shell.name ? shown : def)))
  return Object.freeze({ ...snapshot, defs, byName: new Map(snapshot.byName).set(shell.name, shown) })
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
