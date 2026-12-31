import type { ConfigModel, ConfigTestResult } from '@agnes/protocol'
import {
  Button,
  contextBudgetLabel,
  ExpandTrack,
  Icon,
  IconButton,
  SearchBar,
  SettingsTag,
} from '@agnes/web-ui'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ModelEditor, modelEditorError } from './model-editor.js'
import {
  ModelDiscovery,
  matchesModel,
  modelSearchLabels,
  modelText,
  modelTitle,
} from './model-manager-discovery.js'
import { ModelRemovalDialog } from './model-removal-dialog.js'

type ManagerProps = {
  models: readonly ConfigModel[]
  defaultId: string
  allowAdd: boolean
  disabled: boolean
  removed: ReadonlyMap<string, ConfigModel>
  retained: ReadonlyMap<string, ConfigModel> | undefined
  /** The account's rows as last saved. */
  saved: ReadonlyMap<string, ConfigModel>
  onChange: (models: ConfigModel[], removed?: Map<string, ConfigModel>) => void
  discover: () => Promise<ConfigTestResult>
  onAddingChange: (adding: boolean) => void
  focusError?: { id: string }
}

function addError(model: ConfigModel, models: readonly ConfigModel[], retained: boolean) {
  if (retained || models.some((item) => item.id === model.id))
    return modelText('模型已存在', 'This model already exists')
  return modelEditorError(model)
}

function revealModelRow(row: HTMLElement) {
  const grid = row.closest<HTMLElement>('.config-detail-grid')
  const track = row.querySelector<HTMLElement>(':scope > .agh-expand-track')
  const content = track?.firstElementChild
  if (!grid || !track?.getAnimations || !content) {
    row.scrollIntoView?.({ block: 'nearest' })
    return
  }

  const transition = track
    .getAnimations()
    .find((a) => 'transitionProperty' in a && a.transitionProperty === 'grid-template-rows')
  const start = grid.scrollTop
  const bounds = row.getBoundingClientRect()
  const remaining = transition ? content.scrollHeight - track.getBoundingClientRect().height : 0
  const margin = Number.parseFloat(getComputedStyle(row).scrollMarginBlockEnd) || 0
  const viewport = grid.getBoundingClientRect()
  let last = start
  let frame = 0
  const follow = () => {
    // Stop following as soon as the user takes over scrolling.
    if (!row.isConnected || Math.abs(grid.scrollTop - last) > 1) return
    const current = row.getBoundingClientRect()
    // Another row above this one may still be expanding. Measure from the initial scroll position.
    const top = current.top - viewport.top + grid.scrollTop - start
    const overflow = top + bounds.height + remaining - grid.clientHeight
    // Keep the summary visible when the entire editor cannot fit.
    let distance = 0
    if (top < 0) distance = top - margin
    else if (overflow > 0) distance = Math.max(0, Math.min(top - margin, overflow + margin))
    // The rendered height already includes the CSS easing and reduced-motion preference.
    const moving =
      remaining > 0 && (transition?.playState === 'running' || transition?.playState === 'paused')
    const progress = moving ? Math.min(1, (current.height - bounds.height) / remaining) : 1
    const next = start + distance * progress
    if (next !== last) {
      grid.scrollTop = next
      last = grid.scrollTop
    }
    if (moving) frame = requestAnimationFrame(follow)
  }
  follow()
  return () => cancelAnimationFrame(frame)
}

type RowProps = {
  model: ConfigModel
  initial: ConfigModel | undefined
  expanded: boolean | undefined
  isDefault: boolean
  automaticLimits: boolean
  disabled: boolean
  onToggle: () => void
  onRemove: () => void
  onEdit: (model: ConfigModel) => void
}

function ModelRow({
  model,
  initial,
  expanded,
  isDefault,
  automaticLimits,
  disabled,
  onToggle,
  onRemove,
  onEdit,
}: RowProps) {
  const panel = useId()
  const title = modelTitle(model)
  const { contextWindow } = model
  const error = modelEditorError(model)
  const edited = initial !== model && JSON.stringify(initial) !== JSON.stringify(model)
  return (
    <div className="account-model-row" data-model-id={model.id} data-open={!!expanded}>
      <div className="account-model-summary">
        <Button
          appearance="ghost"
          className="account-model-toggle"
          title={model.id}
          aria-expanded={!!expanded}
          aria-controls={panel}
          onClick={onToggle}
        >
          <Icon name="chevron-right" />
          <span className="account-model-name">{title}</span>
          {title !== model.id && <small className="account-model-id">{model.id}</small>}
          {isDefault && <SettingsTag tone="brand">{modelText('默认', 'Default')}</SettingsTag>}
          {edited && <span className="account-model-dot" title={modelText('未保存', 'Unsaved')} />}
          {error && !expanded && (
            <span className="account-model-error" title={error}>
              !
            </span>
          )}
          <small
            className="account-model-capacity"
            title={
              contextWindow
                ? `${contextWindow.toLocaleString('en-US')} ${modelText('Token', 'tokens')}`
                : undefined
            }
          >
            {contextWindow ? contextBudgetLabel(contextWindow) : '—'}
          </small>
        </Button>
        <IconButton
          name="trash-2"
          label={modelText('移除 ', 'Remove ') + title}
          disabled={disabled || isDefault}
          {...(isDefault
            ? { disabledReason: modelText('请先更换默认模型', 'Choose another default model first') }
            : {})}
          onClick={onRemove}
        />
      </div>
      <ExpandTrack id={panel} open={!!expanded}>
        {expanded !== undefined && (
          <ModelEditor
            model={model}
            automaticLimits={automaticLimits}
            disabled={disabled}
            onChange={onEdit}
          />
        )}
        {expanded && error && (
          <div role="alert" className="account-model-error">
            {error}
          </div>
        )}
      </ExpandTrack>
    </div>
  )
}

/** Mount once per account/connection draft so removed models and pending discoveries stay local. */
export function AccountModelManager({
  models,
  removed,
  retained,
  saved,
  defaultId,
  allowAdd,
  disabled,
  onChange,
  discover,
  onAddingChange,
  focusError,
}: ManagerProps) {
  const [initial] = useState(() => new Map(models.map((model) => [model.id, model])))
  const [expanded, setExpanded] = useState(new Map<string, boolean>())
  const [query, setQuery] = useState('')
  const [adding, setAdding] = useState<ConfigModel>()
  const [removalId, setRemovalId] = useState<string>()
  const removal = models.find((model) => model.id === removalId)
  const list = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const target = useRef<string>()
  const creating = !!adding
  const shown = models.filter((model) => matchesModel(model, query))
  const error = adding && addError(adding, models, !!retained?.has(adding.id) && !removed.has(adding.id))
  const addLabel = modelText('添加模型', 'Add model')

  useLayoutEffect(() => {
    if (creating) list.current?.querySelector<HTMLInputElement>('input')?.focus()
  }, [creating])

  useLayoutEffect(() => {
    if (!focusError) return
    setQuery('')
    target.current = focusError.id
    setExpanded((prev) => new Map(prev).set(focusError.id, true))
  }, [focusError])

  useLayoutEffect(() => {
    const id = target.current
    if (id === undefined || !expanded.get(id)) return
    target.current = undefined
    const row = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-model-id]') ?? []).find(
      (node) => node.dataset.modelId === id,
    )
    const field =
      row?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      row?.querySelector<HTMLElement>('.account-model-toggle')
    field?.focus({ preventScroll: true })
    if (row) return revealModelRow(row)
  }, [expanded])

  function changeSelection(next: ConfigModel[], cache: Map<string, ConfigModel>) {
    const open = new Map(expanded)
    for (const id of cache.keys()) open.delete(id)
    setExpanded(open)
    onChange(next, cache)
  }

  function finishAdd() {
    setAdding(undefined)
    onAddingChange(false)
  }

  function add() {
    if (!adding || error || disabled || !allowAdd) return
    const model = { ...adding, name: modelTitle(adding) }
    setQuery('')
    target.current = model.id
    setExpanded(new Map(expanded).set(model.id, true))
    const cache = new Map(removed)
    cache.delete(model.id)
    onChange([model, ...models], cache)
    finishAdd()
  }

  function cancel() {
    finishAdd()
    queueMicrotask(() => trigger.current?.focus())
  }

  return (
    <div className="account-model-manager">
      <div className="account-model-tools">
        <strong>{modelText('模型管理', 'Manage models')}</strong>
        <small>{models.length}</small>
        <SearchBar {...modelSearchLabels()} value={query} onChange={setQuery} />
        <div className="account-model-actions">
          {allowAdd && (
            <Button
              ref={trigger}
              data-testid="account-add-model"
              icon={<Icon name="plus" />}
              disabled={disabled || !!adding}
              onClick={() => {
                setQuery('')
                setAdding({ id: '', name: '' })
                onAddingChange(true)
              }}
            >
              {addLabel}
            </Button>
          )}
          <ModelDiscovery
            models={models}
            removed={removed}
            retained={retained}
            saved={saved}
            defaultId={defaultId}
            declares={allowAdd}
            disabled={disabled}
            discover={discover}
            onApply={(next, cache) => {
              setQuery('')
              changeSelection(next, cache)
            }}
          />
        </div>
      </div>
      <div className="account-model-list" ref={list}>
        {adding && (
          <div className="account-model-row" data-open="true">
            <div className="account-model-summary">
              <Button appearance="ghost" className="account-model-toggle" onClick={cancel}>
                <Icon name="chevron-down" />
                {addLabel}
              </Button>
            </div>
            <ModelEditor
              model={adding}
              adding
              automaticLimits={allowAdd}
              disabled={disabled || !allowAdd}
              onChange={setAdding}
            />
            <div className="account-model-create">
              <small role="status" className="account-model-error">
                {adding.id && error}
              </small>
              <Button onClick={cancel}>{modelText('取消添加', 'Cancel')}</Button>
              <Button appearance="primary" disabled={disabled || !allowAdd || !!error} onClick={add}>
                {modelText('添加到列表', 'Add to list')}
              </Button>
            </div>
          </div>
        )}
        {shown.map((model) => (
          <ModelRow
            key={model.id}
            model={model}
            initial={initial.get(model.id)}
            automaticLimits={allowAdd}
            expanded={expanded.get(model.id)}
            disabled={disabled}
            isDefault={model.id === defaultId}
            onToggle={() => {
              const opening = !expanded.get(model.id)
              target.current = opening ? model.id : undefined
              setExpanded(new Map(expanded).set(model.id, opening))
            }}
            onEdit={(next) => onChange(models.map((item) => (item.id === model.id ? next : item)))}
            onRemove={() => setRemovalId(model.id)}
          />
        ))}
        {!shown.length && !adding && (
          <div role="status" className="account-model-empty">
            {models.length
              ? modelText('没有匹配的模型', 'No matching models')
              : modelText('尚未添加模型', 'No models added yet')}
          </div>
        )}
      </div>
      {removal && (
        <ModelRemovalDialog
          models={[removal]}
          disabled={disabled || removal.id === defaultId}
          onCancel={() => setRemovalId(undefined)}
          onConfirm={() => {
            setRemovalId(undefined)
            changeSelection(
              models.filter((item) => item.id !== removal.id),
              new Map(removed).set(removal.id, removal),
            )
          }}
        />
      )}
    </div>
  )
}
