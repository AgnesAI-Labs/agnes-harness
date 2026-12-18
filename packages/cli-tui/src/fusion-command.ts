import type { TuiApp } from './app.js'
import type { SlashResult } from './commands.js'
import { escapeControl } from './component.js'
import {
  clearFusionSelection,
  FUSION_PRESET,
  type FusionPreview,
  fusionChoiceInput,
  fusionCurrent,
  isFusionActive,
  previewFusionSelection,
  readFusionPreference,
  rememberFusionBaseModel,
  rememberFusionBasePreset,
  resolveFusionBasePreset,
  restoreFusionBaseModel,
  rollbackChoicesFromCurrent,
  rollbackFailedFusionEntry,
  rollbackStagedFusion,
  setFusionChoices,
  setFusionEnabled,
  stageFusionSelection,
  syncFusionPrimaryModel,
} from './fusion-session.js'
import { tt } from './locale-extended.js'

const SELECTOR = /^[^/\s]+\/\S+$/

type ChoiceUpdate = 'current' | null | { planner: string; worker: string }
type ParsedModelArgs = { choice: ChoiceUpdate } | { error: SlashResult }

function clean(text: string): string {
  return escapeControl(text).replace(/\s+/g, ' ').trim()
}

/** Renders exactly what the profile service resolved; the TUI keeps no shadow selection engine. */
export function renderFusionPreview(preview: FusionPreview, locale: string): string[] {
  const selection = preview.resolvedSelection
  const lines = [
    tt('fusion.eligibility', locale, {
      state: tt(preview.eligible ? 'fusion.eligible' : 'fusion.ineligible', locale),
      count: preview.distinctCanonicalCount,
      strategy: preview.rationale?.strategy ?? '-',
    }),
  ]
  if (selection) {
    lines.push(
      tt('fusion.preview', locale, {
        planner: clean(selection.planner.selector),
        plannerMode: tt(
          selection.mode.planner === 'auto' ? 'fusion.mode.auto' : 'fusion.mode.manual',
          locale,
        ),
        worker: clean(selection.worker.selector),
        workerMode: tt(selection.mode.worker === 'auto' ? 'fusion.mode.auto' : 'fusion.mode.manual', locale),
      }),
    )
  } else if (preview.error) {
    lines.push(tt('fusion.previewError', locale, { reason: clean(preview.error) }))
  }
  const warnings = preview.rationale?.warnings ?? []
  if (warnings.length) lines.push(tt('fusion.warnings', locale, { warnings: warnings.map(clean).join('; ') }))
  return lines
}

function usage(locale: string): SlashResult {
  return { text: tt('fusion.usage', locale) }
}

function refusal(kind: 'unavailable' | 'invalid', preview: FusionPreview, locale: string): SlashResult {
  const reason = clean(preview.error ?? tt('fusion.ineligible', locale))
  return {
    text: [
      tt(kind === 'unavailable' ? 'fusion.unavailable' : 'fusion.invalid', locale, { reason }),
      ...renderFusionPreview(preview, locale),
    ].join('\n'),
    presentation: 'transcript',
  }
}

function choiceLabel(value: string | undefined, locale: string): string {
  return value === undefined || value === 'auto' ? tt('fusion.auto', locale) : clean(value)
}

function nextLine(app: TuiApp): string {
  const preference = readFusionPreference(app)
  return tt('fusion.statusNext', app.locale, {
    state: tt(preference.enabled ? 'fusion.state.on' : 'fusion.state.off', app.locale),
    planner: choiceLabel(preference.planner, app.locale),
    worker: choiceLabel(preference.worker, app.locale),
  })
}

async function currentLine(app: TuiApp): Promise<string> {
  const current = await fusionCurrent(app)
  if (!current.active) return tt('fusion.current.plain', app.locale)
  const planner = current.childModels[0]
  const worker = current.childModels[1]
  if (!planner || !worker) return tt('fusion.current.unknown', app.locale)
  return tt('fusion.current.fusion', app.locale, { planner: clean(planner), worker: clean(worker) })
}

async function status(app: TuiApp): Promise<SlashResult> {
  const preference = readFusionPreference(app)
  const [preview, current] = await Promise.all([
    previewFusionSelection(app, fusionChoiceInput(preference)),
    currentLine(app),
  ])
  return {
    text: [nextLine(app), current, ...renderFusionPreview(preview, app.locale)].join('\n'),
    presentation: 'transcript',
  }
}

function choiceToInput(app: TuiApp, choice: ChoiceUpdate): { planner?: string; worker?: string } {
  if (choice === 'current') return fusionChoiceInput(readFusionPreference(app))
  if (choice === null) return { planner: 'auto', worker: 'auto' }
  return { planner: choice.planner, worker: choice.worker }
}

function parseModelArgs(args: readonly string[], locale: string): ParsedModelArgs {
  if (args.length === 0) return { choice: 'current' }
  if (args.length === 1 && args[0] === 'auto') return { choice: null }
  if (args.length !== 2) return { error: usage(locale) }
  const [planner = '', worker = ''] = args
  if (!SELECTOR.test(planner) || !SELECTOR.test(worker))
    return {
      error: { text: tt('fusion.invalid', locale, { reason: tt('fusion.selectorExpected', locale) }) },
    }
  return { choice: { planner, worker } }
}

async function enable(app: TuiApp, args: readonly string[]): Promise<SlashResult> {
  const parsed = parseModelArgs(args, app.locale)
  if ('error' in parsed) return parsed.error
  const choice = parsed.choice
  const input = choiceToInput(app, choice)
  const preview = await previewFusionSelection(app, input)
  if (!preview.resolvedSelection)
    return refusal(choice === 'current' ? 'unavailable' : 'invalid', preview, app.locale)
  const current = await fusionCurrent(app).catch(() => undefined)
  const active = current?.active === true
  const rollbackChoices = rollbackChoicesFromCurrent(app, current)
  if (!active) {
    rememberFusionBasePreset(app, app.session.id, current?.preset)
    rememberFusionBaseModel(app, app.session.id, current)
  }
  const staged = await stageFusionSelection(app, app.session.id, input, { activateNow: true })
  if (!active) {
    try {
      await app.session.setPreset(FUSION_PRESET)
    } catch (error) {
      await clearFusionSelection(app, app.session.id).catch(() => undefined)
      throw error
    }
    app.statusBar?.setPreset(FUSION_PRESET)
  }
  const planner = staged.resolvedSelection.planner
  try {
    await app.session.setModel({
      slot: 'primary',
      route: planner.route,
      model: planner.model,
      thinking: planner.defaultThinking,
    })
  } catch (error) {
    if (active) await rollbackStagedFusion(app, app.session.id, rollbackChoices)
    else await rollbackFailedFusionEntry(app, app.session.id)
    throw error
  }
  syncFusionPrimaryModel(app, planner)
  if (active) app.statusBar?.setPreset(FUSION_PRESET)
  if (choice !== 'current') setFusionChoices(app, choice)
  setFusionEnabled(app, true)
  const rendered: FusionPreview = {
    ...preview,
    resolvedSelection: staged.resolvedSelection,
    rationale: staged.resolvedSelection.rationale,
  }
  return {
    text: [
      tt(active ? 'fusion.updated' : 'fusion.enabled', app.locale),
      ...renderFusionPreview(rendered, app.locale),
    ].join('\n'),
    presentation: 'transcript',
  }
}

async function disable(app: TuiApp): Promise<SlashResult> {
  const active = await isFusionActive(app)
  if (active) {
    const targetPreset = resolveFusionBasePreset(app, app.session.id)
    await app.session.setPreset(targetPreset)
    await clearFusionSelection(app, app.session.id).catch(() => undefined)
    await restoreFusionBaseModel(app, app.session)
    rememberFusionBasePreset(app, app.session.id, targetPreset)
    app.statusBar?.setPreset(targetPreset)
  }
  setFusionEnabled(app, false)
  return { text: tt(active ? 'fusion.disabledLive' : 'fusion.disabled', app.locale) }
}

async function models(app: TuiApp, args: readonly string[]): Promise<SlashResult> {
  const parsed = parseModelArgs(args, app.locale)
  if ('error' in parsed) return parsed.error
  const choice = parsed.choice
  const input = choiceToInput(app, choice)
  const preview = await previewFusionSelection(app, input)
  if (!preview.resolvedSelection) return refusal('invalid', preview, app.locale)
  if (choice === 'current')
    return {
      text: [nextLine(app), ...renderFusionPreview(preview, app.locale)].join('\n'),
      presentation: 'transcript',
    }
  const current = await fusionCurrent(app).catch(() => undefined)
  const active = current?.active === true
  let rendered = preview
  if (active) {
    const rollbackChoices = rollbackChoicesFromCurrent(app, current)
    const staged = await stageFusionSelection(app, app.session.id, input, { activateNow: true })
    const planner = staged.resolvedSelection.planner
    try {
      await app.session.setModel({
        slot: 'primary',
        route: planner.route,
        model: planner.model,
        thinking: planner.defaultThinking,
      })
    } catch (error) {
      await rollbackStagedFusion(app, app.session.id, rollbackChoices)
      throw error
    }
    syncFusionPrimaryModel(app, planner)
    rendered = {
      ...preview,
      resolvedSelection: staged.resolvedSelection,
      rationale: staged.resolvedSelection.rationale,
    }
  }
  setFusionChoices(app, choice)
  const heading = tt(active ? 'fusion.modelsUpdated' : 'fusion.modelsSaved', app.locale)
  return {
    text: [heading, ...renderFusionPreview(rendered, app.locale)].join('\n'),
    presentation: 'transcript',
  }
}

/** `/fusion` configures future sessions and switches or hot-updates the active session live. */
export async function fusionSlash(app: TuiApp, args: readonly string[]): Promise<SlashResult> {
  const [action = 'status', ...rest] = args
  if (action === 'status' && rest.length === 0) return status(app)
  if (action === 'on') return enable(app, rest)
  if (action === 'off' && rest.length === 0) return disable(app)
  if (action === 'models') return models(app, rest)
  return usage(app.locale)
}
