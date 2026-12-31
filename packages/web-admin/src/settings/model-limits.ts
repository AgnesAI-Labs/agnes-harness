import type { ConfigModel } from '@agnes/protocol'

/** What the host assumes for a model that nobody has described. */
const FALLBACK_WINDOW = 128_000
const FALLBACK_OUTPUT = 8_192

/** The output limit the host gives an unknown model with this window. */
const automaticOutput = (window = FALLBACK_WINDOW) =>
  window >= 1_000_000 ? 128_000 : Math.min(window, FALLBACK_OUTPUT)

const hasFallbackLimits = (model: ConfigModel) =>
  model.contextWindow === FALLBACK_WINDOW && model.maxTokens === FALLBACK_OUTPUT

/**
 * Sets or clears one limit by hand. Later endpoint reports keep the limits of a marked model, so a
 * limit that is only a default is cleared here and stays automatic.
 */
export function editLimit(
  model: ConfigModel,
  key: 'contextWindow' | 'maxTokens',
  value: number | undefined,
  automaticLimits: boolean,
): ConfigModel {
  const next = { ...model }
  if (value === undefined) delete next[key]
  else next[key] = value
  // Earlier versions marked the fallback pair even when nobody had chosen it.
  if (automaticLimits && (!model.limitsUserOverride || hasFallbackLimits(model))) {
    if (key === 'contextWindow' && model.maxTokens === automaticOutput(model.contextWindow))
      delete next.maxTokens
    if (key === 'maxTokens' && model.contextWindow === FALLBACK_WINDOW) delete next.contextWindow
  }
  if (next.contextWindow === undefined && next.maxTokens === undefined) delete next.limitsUserOverride
  else if (value !== undefined) next.limitsUserOverride = true
  return next
}

/**
 * Applies a new listing to a selected row. Limits edited since the last save are left alone. Of the
 * others, defaults are replaced and a lower listed value wins.
 */
export function refreshLimits(
  model: ConfigModel,
  saved: ConfigModel | undefined,
  listed: ConfigModel | undefined,
): ConfigModel {
  if (!listed) return model
  const chosen = !!model.limitsUserOverride
  if (hasFallbackLimits(model)) {
    const edited = chosen && !(saved?.limitsUserOverride && hasFallbackLimits(saved))
    if (edited || !listed.contextWindow || !listed.maxTokens || hasFallbackLimits(listed)) return model
    const { limitsUserOverride: _echo, ...rest } = model
    return { ...rest, contextWindow: listed.contextWindow, maxTokens: listed.maxTokens }
  }
  const pick = (key: 'contextWindow' | 'maxTokens', automatic: number) => {
    const current = model[key]
    const report = listed[key]
    if (current === undefined) return report === automatic ? undefined : report
    const edited = chosen && current !== saved?.[key]
    return report === undefined || edited ? current : Math.min(current, report)
  }
  const contextWindow = pick('contextWindow', FALLBACK_WINDOW)
  const output = pick('maxTokens', automaticOutput(listed.contextWindow))
  const maxTokens = output && Math.min(output, contextWindow ?? output)
  if (contextWindow === model.contextWindow && maxTokens === model.maxTokens) return model
  return {
    ...model,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  }
}
