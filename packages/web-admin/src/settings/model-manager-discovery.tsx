import type { ConfigModel, ConfigTestResult } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { Button, ConfirmDialog, Icon, SearchBar, SettingsCheckbox } from '@agnes/web-ui'
import { useState } from 'react'
import { catalogueErrorText } from './account-compatible.js'
import { ModelRemovalDialog } from './model-removal-dialog.js'

export function modelText(zh: string, en: string) {
  return typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')
    ? zh
    : en
}

export function modelTitle(model: ConfigModel) {
  return model.name.trim() || model.id
}

export function matchesModel(model: ConfigModel, query: string) {
  const term = query.trim().toLowerCase()
  return !term || model.id.toLowerCase().includes(term) || model.name.toLowerCase().includes(term)
}

export function modelSearchLabels() {
  return {
    label: tr('settings.modelPicker.searchAria'),
    placeholder: modelText('搜索模型名称或 ID', 'Search by model name or ID'),
  }
}

/** The host's fallback limits, saved while nobody had described the model. */
const hasFallbackLimits = (model: ConfigModel) => model.contextWindow === 128_000 && model.maxTokens === 8_192

/** Selected rows keep their draft, except for fallback limits that the endpoint can now replace. */
function refreshLimits(model: ConfigModel, listed: ConfigModel | undefined): ConfigModel {
  if (!listed?.contextWindow || !listed.maxTokens || !hasFallbackLimits(model) || hasFallbackLimits(listed))
    return model
  const { limitsUserOverride: _echo, ...rest } = model
  return { ...rest, contextWindow: listed.contextWindow, maxTokens: listed.maxTokens }
}

type Preview = { loading: true } | { loading: false; result: ConfigTestResult | undefined }

type DiscoveryProps = {
  models: readonly ConfigModel[]
  removed: ReadonlyMap<string, ConfigModel>
  retained: ReadonlyMap<string, ConfigModel> | undefined
  defaultId: string
  /** The account declares its own models, so their limits come from this list. */
  declares: boolean
  disabled: boolean
  discover: () => Promise<ConfigTestResult>
  onApply: (next: ConfigModel[], removed: Map<string, ConfigModel>) => void
}

export function ModelDiscovery({
  models,
  removed,
  retained,
  defaultId,
  declares,
  disabled,
  discover,
  onApply,
}: DiscoveryProps) {
  const [preview, setPreview] = useState<Preview>()
  const [query, setQuery] = useState('')
  const [changes, setChanges] = useState(new Map<string, boolean>())
  const [confirming, setConfirming] = useState(false)

  async function fetchModels() {
    const pending: Preview = { loading: true }
    setPreview(pending)
    setQuery('')
    setChanges(new Map())
    let result: ConfigTestResult | undefined
    try {
      result = await discover()
    } catch {
      // Raw transport errors may contain private endpoint details.
    }
    // Closing or reopening the dialog retires even an uncancellable request.
    setPreview((current) => (current === pending ? { loading: false, result } : current))
  }

  const result = preview && !preview.loading ? preview.result : undefined
  const error = result?.catalogueError
    ? catalogueErrorText(result.catalogueError)
    : !result
      ? modelText('获取模型失败，请重试。', 'Could not fetch models. Try again.')
      : undefined
  const chosen = new Map(models.map((model) => [model.id, model]))
  const excluded = new Set(result?.verified ? result.excludedModelIds : [])
  const unavailable = [...excluded].filter((id) => chosen.has(id))
  const candidates = new Map<string, ConfigModel>()
  for (const model of result?.models ?? []) {
    if (!excluded.has(model.id) && !candidates.has(model.id))
      candidates.set(model.id, chosen.get(model.id) ?? removed.get(model.id) ?? model)
  }

  // Retained IDs are already selected on the host. Keep them out of the visible
  // account projection, even if the latest preview has recovered them.
  const hidden = result?.verified && !error ? retained : undefined
  const missing = new Map<string, ConfigModel>()
  if (hidden) {
    for (const model of [...models, ...removed.values(), ...hidden.values()]) {
      if (!candidates.has(model.id) && !missing.has(model.id)) missing.set(model.id, model)
    }
  }
  const list = [...candidates.values(), ...missing.values()]
  const shown = [...candidates.values()].filter((model) => matchesModel(model, query))
  const absent = [...missing.values()].filter((model) => matchesModel(model, query))
  const selected = (id: string) => chosen.has(id) || (!!hidden?.has(id) && !removed.has(id))
  const editable = shown.filter((model) => model.id !== defaultId)
  const checked = ({ id }: ConfigModel) => id === defaultId || (changes.get(id) ?? selected(id))
  const all = editable.length > 0 && editable.every(checked)

  function select(rows: ConfigModel[], value: boolean) {
    const next = new Map(changes)
    for (const { id } of rows) {
      if (selected(id) === value) next.delete(id)
      else next.set(id, value)
    }
    setChanges(next)
  }

  const removing = ({ id }: ConfigModel) => id !== defaultId && changes.get(id) === false
  const removals = list.filter(removing)
  const added = list.filter(({ id }) => changes.get(id) && !chosen.has(id) && !hidden?.has(id))
  function apply() {
    if (removals.length && !confirming) {
      setConfirming(true)
      return
    }
    setConfirming(false)
    setPreview(undefined)
    const listed = new Map(
      declares && result?.verified ? result.models.map((model) => [model.id, model]) : [],
    )
    const kept = models
      .filter((model) => !removing(model))
      .map((model) => refreshLimits(model, listed.get(model.id)))
    if (!changes.size && kept.every((model, index) => model === models[index])) return
    const cache = new Map(removed)
    for (const model of removals) cache.set(model.id, model)
    for (const [id, checked] of changes) if (checked) cache.delete(id)
    onApply([...kept, ...added], cache)
  }

  function renderChoice(model: ConfigModel) {
    return (
      <SettingsCheckbox
        key={model.id}
        title={model.id}
        value={model.id}
        label={
          <span title={model.id}>
            {modelTitle(model)}
            {modelTitle(model) !== model.id && <small> {model.id}</small>}
          </span>
        }
        checked={checked(model)}
        disabled={disabled || model.id === defaultId}
        onChange={(event) => select([model], event.target.checked)}
      />
    )
  }

  const cancel = () => setPreview(undefined)
  return (
    <>
      <Button
        data-testid="compatible-fetch-models"
        icon={<Icon name="refresh-cw" />}
        disabled={disabled || !!preview}
        onClick={fetchModels}
      >
        {tr('accounts.compatible.fetch')}
      </Button>
      {confirming && (
        <ModelRemovalDialog
          models={removals}
          addedCount={added.length}
          disabled={disabled}
          onCancel={() => setConfirming(false)}
          onConfirm={apply}
        />
      )}
      {preview && !confirming && (
        <ConfirmDialog
          open
          centered
          width={460}
          title={modelText('选择模型', 'Choose models')}
          onCancel={cancel}
          cancelLabel={tr('accounts.cancel')}
          confirmLabel={
            error && !preview.loading ? modelText('重试', 'Retry') : modelText('更新列表', 'Update list')
          }
          confirmDisabled={disabled || preview.loading || (!error && !list.length)}
          onConfirm={error ? fetchModels : apply}
        >
          {!error && (
            <div className="account-discovery-footer">
              <small role="status">
                {modelText('已选', 'Selected')} {list.filter(checked).length} / {list.length}
              </small>
            </div>
          )}
          {preview.loading ? (
            <div role="status">{modelText('正在获取模型…', 'Fetching models…')}</div>
          ) : error ? (
            <div role="alert">{error}</div>
          ) : (
            <>
              {!!unavailable.length && (
                <p className="account-model-error" role="alert">
                  {modelText(
                    '以下模型不支持聊天，请检查默认模型和绑定后移除。',
                    'These models do not support chat. Check the default and bindings before removing them.',
                  )}{' '}
                  {unavailable.join(', ')}
                </p>
              )}
              <SearchBar
                {...modelSearchLabels()}
                value={query}
                onChange={setQuery}
                actions={
                  <Button
                    appearance="link"
                    disabled={disabled || !editable.length}
                    onClick={() => select(editable, !all)}
                  >
                    {all ? modelText('取消全选', 'Deselect all') : tr('accounts.compatible.selectAll')}
                  </Button>
                }
              />
              <div className="account-discovery-list">
                {shown.map(renderChoice)}
                {!!absent.length && (
                  <fieldset className="account-discovery-missing">
                    <legend>
                      {modelText('未在最新列表中找到', 'Not in the latest list')}
                      <small>{absent.length}</small>
                    </legend>
                    {absent.map(renderChoice)}
                  </fieldset>
                )}
                {!shown.length && !absent.length && (
                  <div role="status">
                    {list.length
                      ? modelText('没有匹配的模型', 'No matching models')
                      : tr('accounts.compatible.error.empty')}
                  </div>
                )}
              </div>
            </>
          )}
        </ConfirmDialog>
      )}
    </>
  )
}
