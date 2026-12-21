import type { TuiApp } from './app.js'
import type { SlashResult } from './commands.js'
import { escapeControl } from './component.js'
import {
  type FusionPreview,
  fusionChoiceInput,
  fusionCurrent,
  previewFusionSelection,
  readFusionPreference,
  setFusionChoices,
  setFusionEnabled,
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

async function locked(app: TuiApp): Promise<boolean> {
  return (await fusionCurrent(app)).active
}

async function enable(app: TuiApp): Promise<SlashResult> {
  if (await locked(app)) return { text: tt('fusion.locked', app.locale) }
  const preference = readFusionPreference(app)
  const preview = await previewFusionSelection(app, fusionChoiceInput(preference))
  if (!preview.resolvedSelection) return refusal('unavailable', preview, app.locale)
  setFusionEnabled(app, true)
  return {
    text: [tt('fusion.enabled', app.locale), ...renderFusionPreview(preview, app.locale)].join('\n'),
    presentation: 'transcript',
  }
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

async function models(app: TuiApp, args: readonly string[]): Promise<SlashResult> {
  const parsed = parseModelArgs(args, app.locale)
  if ('error' in parsed) return parsed.error
  const choice = parsed.choice
  if (choice !== 'current' && (await locked(app))) return { text: tt('fusion.locked', app.locale) }
  const preference = readFusionPreference(app)
  const input =
    choice === 'current'
      ? fusionChoiceInput(preference)
      : choice === null
        ? { planner: 'auto', worker: 'auto' }
        : { planner: choice.planner, worker: choice.worker }
  const preview = await previewFusionSelection(app, input)
  if (!preview.resolvedSelection) return refusal('invalid', preview, app.locale)
  if (choice !== 'current') setFusionChoices(app, choice)
  const heading = choice === 'current' ? nextLine(app) : tt('fusion.modelsSaved', app.locale)
  return {
    text: [heading, ...renderFusionPreview(preview, app.locale)].join('\n'),
    presentation: 'transcript',
  }
}

/** `/fusion` configures only future sessions; a session's staged Planner/Worker pair is immutable. */
export async function fusionSlash(app: TuiApp, args: readonly string[]): Promise<SlashResult> {
  const [action = 'status', ...rest] = args
  if (action === 'status' && rest.length === 0) return status(app)
  if (action === 'on' && rest.length === 0) return enable(app)
  if (action === 'off' && rest.length === 0) {
    setFusionEnabled(app, false)
    return { text: tt('fusion.disabled', app.locale) }
  }
  if (action === 'models') return models(app, rest)
  return usage(app.locale)
}
