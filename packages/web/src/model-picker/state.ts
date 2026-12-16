import {
  type ConfigAccount,
  type ModelSettings,
  minimumContextBudget,
  type ThinkingLevel,
} from '@agnes/protocol'
import {
  contextBudgetPresets,
  modelThinkingOptions,
  parseContextBudget,
  type SessionAuxiliarySnapshot,
} from '@agnes/web-ui'
import type { ModelPickerOption, ModelPickerSettings } from './types.js'

type Translate = (key: string, vars?: Record<string, string | number>) => string

/** Display metadata is account-scoped; the runtime catalogue still owns IDs and capabilities. */
export function namedModels(
  models: readonly ModelPickerOption[],
  accounts: readonly Pick<ConfigAccount, 'route' | 'label' | 'models'>[],
): ModelPickerOption[] {
  const names = new Map(
    accounts.map((account) => [
      account.route,
      {
        label: account.label,
        models: new Map(account.models.map((model) => [model.id, model.name])),
      },
    ]),
  )
  return models.map((model) => {
    const account = names.get(model.route)
    const name = account?.models.get(model.id)
    return { ...model, ...(account ? { label: account.label } : {}), ...(name ? { name } : {}) }
  })
}

export function sameOption(
  left: ModelPickerOption | undefined,
  right: ModelPickerOption | undefined,
): boolean {
  return left?.route === right?.route && left?.id === right?.id
}

/** Effort choices: Auto first, then model-declared levels; strip raw-value suffixes from labels (High · high → High). */
export function thinkingChoices(
  settings: ModelPickerSettings | undefined,
  t: Translate,
): Array<{ label: string; value: string }> {
  if (!settings?.thinkingLevelMap) return []
  return modelThinkingOptions(settings.thinkingLevelMap, t).map((option) => ({
    value: option.value,
    label: option.value ? option.label.replace(/ · .*$/, '') : t('modelSettings.presetAuto'),
  }))
}

/** Without model-declared effort levels only Auto remains; the main menu says unsupported without opening a subpage. */
export function thinkingSupported(settings: ModelPickerSettings | undefined, t: Translate): boolean {
  return thinkingChoices(settings, t).length > 1
}

/** Count of session background model slots differing from defaults; 0 means both follow defaults. */
export function changedSlots(snapshot: SessionAuxiliarySnapshot): number {
  // An unset default resolves to the preset's route, which the client cannot see, so it never counts.
  return (['fast', 'verifier'] as const).filter((slot) => {
    const fallback = snapshot.defaults?.[slot]
    return (
      !!fallback && (snapshot[slot]?.route !== fallback.route || snapshot[slot]?.model !== fallback.model)
    )
  }).length
}

/** Return a saved effort outside the model-declared range so the UI can report it inline. */
export function unavailableThinking(
  settings: ModelPickerSettings | undefined,
  t: Translate,
): string | undefined {
  const saved = settings?.thinking
  if (!saved) return undefined
  return thinkingChoices(settings, t).some((option) => option.value === saved) ? undefined : saved
}

/** Effort shown after the model name on the trigger; hidden when automatic or unavailable. */
export function thinkingBadge(settings: ModelPickerSettings | undefined, t: Translate): string | undefined {
  const saved = settings?.thinking
  if (!saved) return undefined
  return thinkingChoices(settings, t).find((option) => option.value === saved)?.label
}

export function budgetChoices(capacity: number): number[] {
  return contextBudgetPresets(capacity)
}

export type BudgetCheck = { valid: true; tokens?: number } | { valid: false; min: number; max: number }

/** An empty string means Auto; other values must fall between the minimum usable budget and model capacity. */
export function checkBudget(raw: string, capacity: number): BudgetCheck {
  const text = raw.trim()
  if (text === '') return { valid: true }
  const tokens = parseContextBudget(text)
  const min = minimumContextBudget(capacity)
  if (tokens === undefined || tokens < min || tokens > capacity) return { valid: false, min, max: capacity }
  return { valid: true, tokens }
}

/** Complete panel draft: send effort and budget together to avoid resetting one when changing the other. */
export function draftSettings(thinking: string, budget: string, capacity: number): ModelSettings | undefined {
  const check = checkBudget(budget, capacity)
  if (!check.valid) return undefined
  return {
    ...(thinking ? { thinking: thinking as ThinkingLevel } : {}),
    ...(check.tokens === undefined ? {} : { contextWindow: check.tokens }),
  }
}
