import type { Translate } from '@agnes/web-conversation/presentation'
import { Button, Icon, Popover, SettingsInput, Tooltip } from '@agnes/web-ui'
import type { WorkspacePickerProps } from '@agnes/web-units/shell'
import { type ReactElement, useEffect, useRef, useState } from 'react'
import { WorkspaceOptions } from './navigation.js'

const NO_MOTION = { motionName: '' }

/** Search, switch, or leave the draft’s project. */
export function WorkspacePickerControl({
  workspace,
  hidden,
  onWorkspace,
  onSelect,
  onRemove,
  t,
}: WorkspacePickerProps & { t: Translate }): ReactElement {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (workspace.disabled || hidden) setOpen(false)
  }, [workspace.disabled, hidden])
  const needle = query.trim().toLowerCase()
  const choices = [...(workspace.choices ?? [])].sort(
    (left, right) => Number(right.available) - Number(left.available),
  )
  const shown = needle
    ? choices.filter((row) => `${row.name}\n${row.path}`.toLowerCase().includes(needle))
    : choices
  const panel = (
    <section
      className="workspace-picker-panel"
      role="dialog"
      aria-label={t('composer.workspace.select')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        setOpen(false)
        trigger.current?.focus({ preventScroll: true })
      }}
    >
      <PickerSearch
        open={open}
        label={t('composer.workspace.search')}
        query={query}
        onQueryChange={setQuery}
      />
      <div className="workspace-option-items">
        <WorkspaceOptions
          compact
          workspaces={shown}
          current={workspace.chats ? undefined : workspace.root}
          t={t}
          {...(onRemove ? { remove: onRemove } : {})}
          select={(row) => {
            setOpen(false)
            onSelect(row)
          }}
        />
      </div>
      <div className="workspace-picker-footer">
        <Button
          appearance="ghost"
          className="workspace-picker-create"
          onClick={() => {
            setOpen(false)
            onWorkspace()
          }}
        >
          <Icon name="plus" />
          {t('composer.workspace.create')}
        </Button>
        {workspace.clearable && (
          <Button
            appearance="ghost"
            className="workspace-picker-leave"
            onClick={() => {
              setOpen(false)
              onSelect('chats')
            }}
          >
            <Icon name="x" />
            {t('composer.workspace.clear')}
          </Button>
        )}
      </div>
    </section>
  )
  return (
    <span className="composer-workspace-picker" hidden={hidden}>
      <Popover
        open={open}
        trigger="click"
        placement="topLeft"
        arrow={false}
        destroyOnHidden={true}
        motion={NO_MOTION}
        rootClassName="workspace-picker-surface composer-picker-popover"
        onOpenChange={(next) => {
          if (next && workspace.disabled) return
          if (next) setQuery('')
          setOpen(next)
        }}
        content={panel}
      >
        <span className="composer-picker-anchor">
          <Tooltip title={workspace.title || workspace.label} disabled={workspace.disabled && !hidden}>
            <Button
              ref={trigger}
              id="composer-workspace"
              className="composer-workspace"
              appearance="ghost"
              size="small"
              hidden={hidden}
              htmlType="button"
              aria-haspopup="dialog"
              aria-expanded={open}
              data-chats={workspace.chats ? 'true' : undefined}
              disabled={workspace.disabled}
            >
              <Icon name="agnes-workspace-folder" />
              <span data-workspace-label={true}>{workspace.label}</span>
              <Icon name="agnes-picker-chevron" className="workspace-picker-chevron" />
            </Button>
          </Tooltip>
        </span>
      </Popover>
    </span>
  )
}

function PickerSearch({
  open,
  label,
  query,
  onQueryChange,
}: {
  open: boolean
  label: string
  query: string
  onQueryChange(query: string): void
}) {
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!open) return
    // The portal may still be measuring its anchor on mount. Focusing must never scroll it into view.
    const frame = requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [open])
  return (
    <div className="workspace-picker-search">
      <Icon name="agnes-search" />
      <SettingsInput
        ref={input}
        role="searchbox"
        autoComplete="off"
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
      />
    </div>
  )
}
