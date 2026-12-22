import type { ConfigModel, ConfigTestResult, ModelSettings } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { Button, Field, renderRegion, SettingsChips, SettingsChipToggle } from '@agnes/web-ui'
import { QUICK_COMPATIBLE_MODELS } from './account-smart-defaults.js'

const MODEL_ID = /^[^\p{Cc}\p{Z}\s]{1,256}$/u

type CatalogueError = NonNullable<ConfigTestResult['catalogueError']>

/** A verified listing replaces discovered capability, never an explicit override. */
function refreshedModel(previous: ConfigModel, listed: ConfigModel | undefined): ConfigModel {
  if (
    listed &&
    !previous.inputUserOverride &&
    previous.thinkingEfforts === undefined &&
    !previous.defaultSettings
  )
    return listed
  if (
    !listed &&
    previous.reasoning === undefined &&
    !previous.thinkingLevelMap &&
    !previous.defaultSettings?.thinking
  )
    return previous
  const next = { ...(listed ?? previous) }
  if (!listed) {
    delete next.reasoning
    delete next.thinkingLevelMap
  } else if (previous.inputUserOverride && previous.input) {
    next.input = previous.input
    next.inputUserOverride = true
  }
  if (previous.thinkingEfforts !== undefined) next.thinkingEfforts = previous.thinkingEfforts
  if (previous.defaultSettings) next.defaultSettings = previous.defaultSettings
  const thinking = next.defaultSettings?.thinking
  const map = next.thinkingEfforts ?? next.thinkingLevelMap
  if (thinking && (!map || !Object.hasOwn(map, thinking))) {
    next.defaultSettings = { ...next.defaultSettings }
    delete next.defaultSettings.thinking
  }
  return next
}

/** Why the endpoint listed nothing, in the reader's words; 404 is usually a missing `/v1`. */
export function catalogueErrorText(error: CatalogueError): string {
  if (error.reason === 'http' && (error.status === 401 || error.status === 403))
    return tr('accounts.compatible.error.notConfigured')
  if (error.reason !== 'http') return tr(`accounts.compatible.error.${error.reason}`)
  return tr(error.status === 404 ? 'accounts.compatible.error.http404' : 'accounts.compatible.error.http', {
    status: String(error.status ?? ''),
  })
}

/**
 * The model list of an OpenAI-compatible account: what the endpoint listed, picked by toggling,
 * and ids typed by hand. The controller saves `models()` and offers the default model from them;
 * a listing that failed says why and leaves hand-typed ids possible.
 */
export function compatibleModelsPanel(host: HTMLElement | undefined, changed: () => void, fetch: () => void) {
  let known = new Map<string, ConfigModel>()
  let listed: string[] = []
  let chosen: string[] = []
  let manualIds = new Set<string>()
  let error: CatalogueError | undefined
  let probeVerified = false
  let endpointValid = true
  let shown = false
  let disabled = false
  const choose = (next: readonly string[], addedManual: readonly string[] = []) => {
    const clean = [...new Set(next.filter((id) => MODEL_ID.test(id)))]
    const nextManual = new Set(addedManual.filter((id) => MODEL_ID.test(id)))
    chosen = clean
    manualIds = new Set(clean.filter((id) => !listed.includes(id) || manualIds.has(id) || nextManual.has(id)))
    render()
    changed()
  }
  const render = () => {
    if (!host) return
    host.hidden = !shown
    if (!shown) return
    const manual = chosen.filter((id) => !listed.includes(id))
    const quickChoices = QUICK_COMPATIBLE_MODELS.filter((id) => !chosen.includes(id))
    const showFetchError = Boolean(error && endpointValid)
    renderRegion(
      host,
      <div className="account-field account-compatible-models">
        <div className="account-field-head">
          <Field className="form-field account-group-heading" label={tr('accounts.compatible.models')} />
          {listed.some((id) => !chosen.includes(id)) && (
            <Button
              appearance="link"
              size="small"
              htmlType="button"
              disabled={disabled}
              onClick={() => choose([...listed, ...manual])}
            >
              {tr('accounts.compatible.selectAll')}
            </Button>
          )}
          <Button
            appearance="link"
            size="small"
            htmlType="button"
            disabled={disabled || !endpointValid}
            onClick={fetch}
          >
            {tr('accounts.compatible.fetch')}
          </Button>
        </div>
        {showFetchError && error && (
          <p className="field-hint" data-tone="warn" role="status">
            {`${catalogueErrorText(error)} ${tr('accounts.compatible.manualStill')}`}
          </p>
        )}
        {listed.length > 0 && (
          <SettingsChipToggle
            label={tr('accounts.compatible.listed')}
            options={listed.map((id) => ({ value: id, label: id }))}
            values={chosen.filter((id) => listed.includes(id))}
            disabled={disabled}
            onChange={(next) => choose([...next, ...manual])}
          />
        )}
        <SettingsChips
          label={tr('accounts.compatible.manual')}
          addLabel={tr('accounts.compatible.add')}
          placeholder={tr('accounts.compatible.manualPlaceholder')}
          values={manual}
          disabled={disabled}
          onChange={(next) => choose([...chosen.filter((id) => listed.includes(id)), ...next], next)}
        />
        {quickChoices.length > 0 && (
          <div className="account-quick-models" data-testid="compatible-quick-models">
            <span className="account-quick-models-label">{tr('accounts.compatible.quickAdd')}</span>
            <div className="account-quick-models-list">
              {quickChoices.map((id) => (
                <Button
                  key={id}
                  size="small"
                  appearance="secondary"
                  htmlType="button"
                  disabled={disabled}
                  data-testid={`compatible-quick-model-${id}`}
                  onClick={() => choose([...chosen, id], [id])}
                >
                  {tr('accounts.compatible.addChip', { model: id })}
                </Button>
              ))}
            </div>
            {listed.length === 0 && !showFetchError && endpointValid && (
              <p className="field-hint">{tr('accounts.compatible.quickAddHint')}</p>
            )}
          </div>
        )}
      </div>,
    )
  }
  return {
    show(on: boolean, off: boolean, valid = true): void {
      if (shown === on && disabled === off && endpointValid === valid) return
      shown = on
      disabled = off
      endpointValid = valid
      render()
    },
    changeConnection() {
      known.clear()
      probeVerified = false
      listed = []
      error = undefined
      render()
    },
    /** A new draft: the saved account's models are chosen, nothing is listed yet. */
    reset(saved: readonly ConfigModel[]): void {
      known.clear()
      for (const model of saved) known.set(model.id, model)
      chosen = saved.map((model) => model.id)
      manualIds = new Set(chosen)
      listed = []
      error = undefined
      probeVerified = false
      render()
    },
    /** Ordered manually entered or quick-added model IDs, distinct from endpoint-discovered models. */
    manualModels(): readonly string[] {
      return chosen.filter((id) => manualIds.has(id))
    },
    /** Restore ordered manually added model IDs onto an in-memory connection draft for the same endpoint. */
    restoreManual(ids: readonly string[], valid = endpointValid): void {
      const clean = [...new Set(ids.filter((id) => MODEL_ID.test(id)))]
      known.clear()
      for (const id of clean) known.set(id, { id, name: id })
      chosen = clean
      manualIds = new Set(clean)
      listed = []
      error = undefined
      probeVerified = false
      endpointValid = valid
      render()
    },
    /** When the compatible endpoint changes, drop stale endpoint models and metadata while keeping manual IDs. */
    clearListed(): void {
      const kept = chosen.filter((id) => manualIds.has(id))
      const changedSelection =
        listed.length > 0 ||
        error !== undefined ||
        probeVerified ||
        known.size > 0 ||
        kept.length !== chosen.length
      known.clear()
      for (const id of kept) known.set(id, { id, name: id })
      listed = []
      error = undefined
      probeVerified = false
      chosen = kept
      if (changedSelection) render()
    },
    /** Mark the live probe as unverified when credentials change without changing the URL. */
    clearProbeVerification(): void {
      probeVerified = false
    },
    /** What a listing returned: its ids to pick from, or why there were none. */
    listed(result: ConfigTestResult, preferredListedId?: string): void {
      if (result.verified && result.excludedModelIds?.length) {
        const excluded = new Set(result.excludedModelIds)
        chosen = chosen.filter((id) => !excluded.has(id))
        for (const id of excluded) {
          known.delete(id)
          manualIds.delete(id)
        }
      }
      if (result.verified) {
        const fresh = new Map<string, ConfigModel>()
        for (const model of result.models) fresh.set(model.id, model)
        for (const [id, previous] of known) fresh.set(id, refreshedModel(previous, fresh.get(id)))
        known = fresh
      }
      listed = result.verified ? result.models.map((model) => model.id) : []
      error = result.catalogueError
      probeVerified = Boolean(result.verified && result.models.length > 0)
      // A draft with nothing chosen offers everything the endpoint listed: the account is ready to
      // save, and each model can be picked in a conversation without a trip back here. Models the
      // person already chose, on a saved account or earlier in this draft, are left as they are;
      // a pending explicit listed default is re-selected on confirmation without marking it manual.
      if (chosen.length === 0) chosen = [...listed]
      else if (preferredListedId && listed.includes(preferredListedId) && !chosen.includes(preferredListedId))
        chosen = [preferredListedId, ...chosen]
      render()
    },
    /** Whether the endpoint has listed models in this draft, so the form can name the next step. */
    hasListed(): boolean {
      return listed.length > 0
    },
    /** Whether the current endpoint and credential passed a live /models verification probe. */
    hasVerifiedProbe(): boolean {
      return probeVerified
    },
    /** Keep edits with the connection's models so refresh can retire unsupported choices before save. */
    settings(id: string): ModelSettings | undefined {
      return known.get(id)?.defaultSettings
    },
    setSettings(id: string, defaultSettings: ModelSettings): void {
      known.set(id, { ...(known.get(id) ?? { id, name: id }), defaultSettings })
    },
    models(): ConfigModel[] {
      return chosen.map((id) => {
        const model: ConfigModel = structuredClone(known.get(id)) ?? { id, name: id }
        // The legacy settings form reads only thinkingLevelMap. These derived fields are not saved.
        if (model.thinkingEfforts) {
          model.reasoning = true
          model.thinkingLevelMap = model.thinkingEfforts
        } else if (model.thinkingEfforts === false) {
          model.reasoning = false
          delete model.thinkingLevelMap
        }
        return model
      })
    },
    tested(): ConfigTestResult {
      const models = this.models()
      return { models, verified: models.length > 0 && endpointValid }
    },
  }
}
