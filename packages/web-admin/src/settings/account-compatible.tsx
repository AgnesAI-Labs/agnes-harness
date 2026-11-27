import type { ConfigModel, ConfigTestResult, ModelSettings } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { Button, Field, renderRegion, SettingsChips, SettingsChipToggle } from '@agnes/web-ui'
import { QUICK_COMPATIBLE_MODELS } from './account-smart-defaults.js'

const MODEL_ID = /^[^\p{Cc}\p{Z}\s]{1,256}$/u

type CatalogueError = NonNullable<ConfigTestResult['catalogueError']>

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
  const known = new Map<string, ConfigModel>()
  let listed: string[] = []
  let chosen: string[] = []
  let error: CatalogueError | undefined
  let shown = false
  let disabled = false
  const choose = (next: readonly string[]) => {
    chosen = [...new Set(next.filter((id) => MODEL_ID.test(id)))]
    render()
    changed()
  }
  const render = () => {
    if (!host) return
    host.hidden = !shown
    if (!shown) return
    const manual = chosen.filter((id) => !listed.includes(id))
    const quickChoices = QUICK_COMPATIBLE_MODELS.filter((id) => !chosen.includes(id))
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
          <Button appearance="link" size="small" htmlType="button" disabled={disabled} onClick={fetch}>
            {tr('accounts.compatible.fetch')}
          </Button>
        </div>
        {error && (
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
          onChange={(next) => choose([...chosen.filter((id) => listed.includes(id)), ...next])}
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
                  onClick={() => choose([...chosen, id])}
                >
                  {tr('accounts.compatible.addChip', { model: id })}
                </Button>
              ))}
            </div>
            {listed.length === 0 && !error && (
              <p className="field-hint">{tr('accounts.compatible.quickAddHint')}</p>
            )}
          </div>
        )}
      </div>,
    )
  }
  return {
    show(on: boolean, off: boolean): void {
      if (shown === on && disabled === off) return
      shown = on
      disabled = off
      render()
    },
    /** A new draft: the saved account's models are chosen, nothing is listed yet. */
    reset(saved: readonly ConfigModel[]): void {
      known.clear()
      for (const model of saved) known.set(model.id, model)
      chosen = saved.map((model) => model.id)
      listed = []
      error = undefined
      render()
    },
    /** What a listing returned: its ids to pick from, or why there were none. */
    listed(result: ConfigTestResult): void {
      for (const model of result.models) {
        const input = known.get(model.id)?.input
        known.set(model.id, { ...model, ...(input === undefined ? {} : { input }) })
      }
      listed = result.models.map((model) => model.id)
      error = result.catalogueError
      // A draft with nothing chosen offers everything the endpoint listed: the account is ready to
      // save, and each model can be picked in a conversation without a trip back here. Models the
      // person already chose, on a saved account or earlier in this draft, are left as they are;
      // "Select all" adds the rest.
      if (chosen.length === 0) chosen = [...listed]
      render()
    },
    /** Whether the endpoint has listed models in this draft, so the form can name the next step. */
    hasListed(): boolean {
      return listed.length > 0
    },
    /** The declared models: chosen ids, carrying what the listing or the saved account knew. */
    models(settings?: ReadonlyMap<string, ModelSettings>): ConfigModel[] {
      return chosen.map((id) => {
        const model = structuredClone(known.get(id)) ?? { id, name: id }
        const defaultSettings = settings?.get(id)
        return defaultSettings === undefined
          ? model
          : { ...model, defaultSettings: structuredClone(defaultSettings) }
      })
    },
    tested(): ConfigTestResult {
      const models = this.models()
      return { models, verified: models.length > 0 }
    },
  }
}
