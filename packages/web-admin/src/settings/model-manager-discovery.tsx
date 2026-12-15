import type { ConfigModel, ConfigTestResult } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { Button, Dialog, Icon, SearchBar, SettingsCheckbox } from '@agnes/web-ui'
import { useState } from 'react'
import { catalogueErrorText } from './account-compatible.js'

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

type Preview = { loading: true } | { loading: false; result: ConfigTestResult | undefined }

type DiscoveryProps = {
  models: readonly ConfigModel[]
  removed: ReadonlyMap<string, ConfigModel>
  defaultId: string
  disabled: boolean
  discover: () => Promise<ConfigTestResult>
  onApply: (next: ConfigModel[]) => void
}

export function ModelDiscovery({ models, removed, defaultId, disabled, discover, onApply }: DiscoveryProps) {
  const [preview, setPreview] = useState<Preview>()
  const [query, setQuery] = useState('')
  const [changes, setChanges] = useState(new Map<string, boolean>())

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

  const list = [...candidates.values()]
  const shown = list.filter((model) => matchesModel(model, query))
  const editable = shown.filter((model) => model.id !== defaultId)
  const checked = ({ id }: ConfigModel) => id === defaultId || (changes.get(id) ?? chosen.has(id))
  const all = editable.length > 0 && editable.every(checked)

  function select(rows: ConfigModel[], value: boolean) {
    const next = new Map(changes)
    for (const { id } of rows) {
      if (chosen.has(id) === value) next.delete(id)
      else next.set(id, value)
    }
    setChanges(next)
  }

  function apply() {
    const kept = models.filter(({ id }) => id === defaultId || changes.get(id) !== false)
    const added = list.filter(({ id }) => changes.get(id) && !chosen.has(id))
    setPreview(undefined)
    if (kept.length !== models.length || added.length) onApply([...kept, ...added])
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
      {preview && (
        <Dialog
          open
          centered
          width={460}
          title={modelText('选择模型', 'Choose models')}
          onCancel={cancel}
          footer={
            <div className="account-discovery-footer">
              {!error && (
                <small role="status">
                  {modelText('已选', 'Selected')} {list.filter(checked).length} / {list.length}
                </small>
              )}
              <Button onClick={cancel}>{tr('accounts.cancel')}</Button>
              {!preview.loading &&
                (error ? (
                  <Button appearance="primary" disabled={disabled} onClick={fetchModels}>
                    {modelText('重试', 'Retry')}
                  </Button>
                ) : (
                  <Button appearance="primary" disabled={disabled || !list.length} onClick={apply}>
                    {modelText('更新列表', 'Update list')}
                  </Button>
                ))}
            </div>
          }
        >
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
                {shown.map((model) => (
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
                ))}
                {!shown.length && (
                  <div role="status">
                    {list.length
                      ? modelText('没有匹配的模型', 'No matching models')
                      : tr('accounts.compatible.error.empty')}
                  </div>
                )}
              </div>
            </>
          )}
        </Dialog>
      )}
    </>
  )
}
