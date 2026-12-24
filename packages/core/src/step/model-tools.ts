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

/** Project only the built-in shell's usage text. The shared registry, execution schema,
 * policy fingerprint and dispatcher stay untouched. Apply before the provider schema is hashed. */
export function directShellView(
  snapshot: RegistrySnapshot,
  sections: readonly string[] | undefined,
  names?: readonly string[],
  presetName?: string,
  unattended = false,
): RegistrySnapshot {
  if (!sections?.includes('tools-direct') || (names && !names.includes('shell'))) return snapshot
  const shell = snapshot.byName.get('shell')
  if (
    shell?.source.trust !== 'builtin' ||
    shell.source.source !== 'agnes/tools-core' ||
    shell.packageIdentity !== '@agnes/base'
  )
    return snapshot
  const controls = ['job_output', 'job_list', 'job_kill'].filter((name) =>
    names ? names.includes(name) : snapshot.byName.has(name),
  )
  if (controls.length === 3 && sections.includes('delivery-review')) {
    const brief: Record<string, string> = {
      read: 'Read a real workspace file with line numbers. Relative paths use the session working directory. Use offset and limit for focused ranges. Reuse a prior read only if the file is still current. Packaged demo fixtures are unavailable.',
      write:
        'Create or overwrite a file. Read a nonempty file in this session before overwriting it. Partial copies can be refused. For targeted changes use edit. For large files write a valid scaffold with unique markers, then fill sections with edit. Aim for at most 8 KiB of generated content per call.',
      edit: 'Replace unique text in one file. Prefer exact text. Whole lines may match with whitespace or common indentation differences. Use edits with oldText/newText or one old_string/new_string pair. Include enough context for a single match. Group edits in order, each sees the preceding changes. Combine overlapping changes. Preserve the rest. Aim for at most 8 KiB of new content per call.',
      shell:
        'Run a session command. Output may spill to an artifact. Avoid piping long commands to tail, which hides progress. Single foreground calls reuse cwd/env where supported. Use persistent:false for fresh state or sessionId for an idle shell. In one batch, submit independent commands only: implicit POSIX calls use fresh bash and yield a job after up to 12s. Use separate turns for dependencies. timeoutMs is capped. Outside batch yields, timeout stops the group (124) unless timeoutToBackground:true. background:true starts a job. Stopping a persistent job closes its shell.',
      job_list:
        'List live jobs and up to five recent completions in this session and lane. Older jobs remain accessible by ID.',
      job_output:
        'Read job output by jobId. Use the returned cursor for new output. waitMs waits up to 5 minutes without stopping the job. Wait only when blocked, otherwise expect a completion notice.',
      job_kill: 'Stop an owned job by jobId. A persistent command closes its shell.',
    }
    if (presetName === 'minimal-code-dv') {
      brief.read += ' To compare images or crops, prefer one compact JPEG labeled grid.'
      brief.write += ' On success the file holds exactly what you sent; no need to read it back.'
      brief.edit += ' On success the changed lines are shown with context; no need to read the file back.'
      if (unattended)
        brief.shell +=
          ' Do not query web/code search engines for task answers. Checking or installing ordinary I/O, media/document-reading, or build utilities needed to inspect files or compile code is normal; for algorithmic, game, or reasoning tasks, implement the logic yourself—never probe for (including via which, command -v, package lookup, or filesystem search), install, or invoke any unrequested specialized external solver or game engine, not even for verification.'
    }
    const byName = new Map(snapshot.byName)
    const defs = Object.freeze(
      snapshot.defs.map((original) => {
        const def = snapshot.byName.get(original.name)
        if (!def) return original
        const d = Object.hasOwn(brief, def.name) ? brief[def.name] : undefined
        if (
          !d ||
          def.source.trust !== 'builtin' ||
          def.packageIdentity !== '@agnes/base' ||
          def.source.source !== (def.name.startsWith('job_') ? 'agnes/jobs' : 'agnes/tools-core')
        )
          return original
        const suffix = def.name === 'read' ? def.description.indexOf(' Also reads artifact://') : -1
        const description = suffix < 0 ? d : d + def.description.slice(suffix)
        const projected = Object.freeze({ ...def, description })
        byName.set(def.name, projected)
        return projected
      }),
    )
    const hash = sha256Hex(
      canonicalJson(defs.map(({ name, description, parameters }) => ({ name, description, parameters }))),
    )
    return Object.freeze({ ...snapshot, defs, byName, hash })
  }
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
