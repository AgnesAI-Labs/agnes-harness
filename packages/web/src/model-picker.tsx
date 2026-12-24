import { tr } from '@agnes/web-foundation/locale-bridge'
import {
  Button,
  contextBudgetLabel,
  Icon,
  ModelSelect,
  SessionAuxiliaryModels,
  type SessionAuxiliarySnapshot,
  Tooltip,
  type Translate,
  useDocumentLanguage,
} from '@agnes/web-ui'
import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { fusionText } from './fusion-locale.js'
import {
  FusionDetails,
  type FusionDraft,
  FusionPicker,
  fusionLabel,
  fusionPairSummary,
} from './fusion-picker.js'
import { SessionModelSettings } from './model-picker/session-settings.js'
import {
  changedSlots,
  sameOption,
  thinkingBadge,
  thinkingChoices,
  thinkingSupported,
} from './model-picker/state.js'
import type { ModelPickerOption, ModelPickerProps } from './model-picker/types.js'

export type {
  ModelPickerOption,
  ModelPickerProps,
  ModelPickerSettings,
  ModelPickerState,
} from './model-picker/types.js'

type PickerProps = ModelPickerProps & { fusion?: FusionDraft | undefined }

/**
 * Session model selector. The app keeps the confirmed model; this component owns only the
 * transient popover: search, the provider-grouped list and the current model's session settings.
 *
 * Selecting switches model and closes the panel; thinking effort and context window belong to the
 * current session model and submit immediately through `onSettingsChange`, without an Apply button.
 */
export function ModelPickerControl(props: PickerProps): ReactElement {
  const { state, t = tr, fusion } = props
  const text = fusionText(useDocumentLanguage())
  const pair = fusion?.active
  const accessibleName = pair ? fusionLabel(fusion, text) : state.accessibleName
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  const disabled = state.disabled || state.pending || (!fusion?.active && state.options.length === 0)
  const badge = pair ? fusionPairSummary(fusion, state.options, text) : thinkingBadge(state.settings, t)

  // The host disables the button during requests; wait until it is enabled before restoring focus or focus falls to body.
  useEffect(() => {
    if (open || disabled || !refocus.current) return
    refocus.current = false
    trigger.current?.focus({ preventScroll: true })
  }, [open, disabled])
  useEffect(() => {
    if (state.disabled) setOpen(false)
  }, [state.disabled])

  const close = (returnFocus: boolean): void => {
    refocus.current = returnFocus
    setOpen(false)
  }
  return (
    <>
      <Tooltip
        title={disabled && state.disabledReason ? state.disabledReason : accessibleName}
        disabled={disabled}
      >
        <Button
          ref={trigger}
          id="model"
          data-fusion={pair ? 'draft' : undefined}
          onClick={() => {
            if (!busy) setOpen(!open)
          }}
          appearance="ghost"
          htmlType="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? 'model-picker-popover' : undefined}
          aria-label={accessibleName}
          aria-busy={state.pending || busy || !!(fusion?.active && fusion.loading)}
          disabled={disabled}
          onKeyDown={(event) => {
            if (disabled || open) return
            if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
            event.preventDefault()
            setOpen(true)
          }}
        >
          {pair && <Icon name="route" size={16} />}
          <span data-model-label={true}>{pair ? text.name : state.label}</span>
          {badge ? (
            <span data-model-level={true} translate={pair && fusion.pair ? 'no' : undefined}>
              {badge}
            </span>
          ) : null}
          <Icon name="agnes-picker-chevron" className="model-chevron" />
        </Button>
      </Tooltip>
      {open && trigger.current && (
        <ModelPanel {...props} t={t} close={close} onBusy={setBusy} anchor={trigger.current} />
      )}
    </>
  )
}

type PanelProps = PickerProps & {
  t: Translate
  close(returnFocus: boolean): void
  onBusy(busy: boolean): void
  anchor: HTMLElement
}

function ModelPanel({
  state,
  fusion,
  t,
  onSelect,
  onSettingsChange,
  onAuxiliaryRead,
  onAuxiliarySelect,
  onError,
  close,
  onBusy,
  anchor,
}: PanelProps): ReactElement {
  type Panel = 'thinking' | 'context' | 'auxiliary' | 'fusion'
  const [panel, setPanel] = useState<Panel>()
  const [expanded, setExpanded] = useState(false)
  const [auxiliary, setAuxiliary] = useState<SessionAuxiliarySnapshot>()
  const [auxiliaryFailed, setAuxiliaryFailed] = useState(false)
  const back = useRef<HTMLButtonElement>(null)
  const returning = useRef<string>()
  const [selecting, setSelecting] = useState(false)
  const [failure, setFailure] = useState<'select' | 'settings'>()
  const request = useRef(0)
  const busy = state.pending || selecting
  const labels = fusionText(useDocumentLanguage())
  const auxiliaryAvailable = state.auxiliaryAvailable && onAuxiliaryRead && onAuxiliarySelect
  useEffect(() => {
    if (!state.auxiliaryAvailable || !onAuxiliaryRead || !onAuxiliarySelect) return
    let disposed = false
    void onAuxiliaryRead()
      .then((value) => {
        if (!disposed) {
          setAuxiliary(value)
          setAuxiliaryFailed(false)
        }
      })
      .catch(() => {
        if (!disposed) setAuxiliaryFailed(true)
      })
    return () => {
      disposed = true
    }
  }, [state.auxiliaryAvailable, onAuxiliaryRead, onAuxiliarySelect])
  useLayoutEffect(() => {
    if (panel) {
      back.current?.focus({ preventScroll: true })
    } else if (returning.current) {
      const doc = anchor.ownerDocument
      const target =
        doc.querySelector<HTMLElement>(`#model-picker-${returning.current}:not(:disabled)`) ??
        doc.querySelector<HTMLElement>('#model-picker-popover [role="combobox"], #model-listbox')
      returning.current = undefined
      target?.focus({ preventScroll: true })
    }
  }, [anchor, panel])
  function enter(next: Panel) {
    returning.current = next
    setPanel(next)
  }
  const titles = {
    fusion: labels.name,
    thinking: t('modelSettings.thinkingLabel'),
    context: t('modelSettings.windowLabel'),
    auxiliary: t('modelSettings.slots.sessionTitle'),
  }
  const capacity = state.settings ? contextBudgetLabel(state.settings.capacity) : ''
  const notes = {
    fusion: labels.summary,
    thinking: state.selected?.id,
    context: t('modelSettings.capacityValue', { capacity }),
    auxiliary: undefined,
  }
  // Only a model with settings can say it has no levels; without them the row is just unavailable.
  const noLevels = !!state.settings && !thinkingSupported(state.settings, t)
  const changed = auxiliary ? changedSlots(auxiliary) : 0
  const settingsAddress = new URLSearchParams(window.location.search)
  settingsAddress.set('settings', 'auxiliary-models')
  const values = {
    thinking: noLevels
      ? t('modelSettings.thinkingUnsupported')
      : (thinkingChoices(state.settings, t).find(
          (choice) => choice.value === (state.settings?.thinking ?? ''),
        )?.label ??
        state.settings?.thinking ??
        t('modelSettings.presetAuto')),
    // The capacity already sits beside the model row, so automatic is not followed by it here.
    context:
      state.settings?.contextWindow === undefined
        ? t('modelSettings.presetAuto')
        : contextBudgetLabel(state.settings.contextWindow),
    auxiliary: !auxiliaryAvailable
      ? t('modelSettings.slots.follow')
      : auxiliaryFailed
        ? t('modelSettings.slots.unavailable')
        : !auxiliary
          ? t('modelSettings.slots.loading')
          : changed
            ? t('modelSettings.slots.changed', { count: changed })
            : t('modelSettings.slots.follow'),
  }

  useEffect(() => {
    if (panel === 'fusion' && !fusion) setPanel(undefined)
  }, [fusion, panel])
  useLayoutEffect(
    () => () => {
      request.current += 1
      onBusy(false)
    },
    [onBusy],
  )

  /** Run one request at a time; keep the panel open during requests and explain failures inline. */
  async function run(kind: 'select' | 'settings', action: () => Promise<boolean>): Promise<void> {
    if (state.disabled || busy) return
    const current = ++request.current
    setSelecting(true)
    onBusy(true)
    setFailure(undefined)
    try {
      const accepted = await action()
      if (current !== request.current) return
      if (accepted) close(true)
    } catch (error) {
      if (current !== request.current) return
      setFailure(kind)
      onError(error)
    } finally {
      if (current === request.current) {
        setSelecting(false)
        onBusy(false)
      }
    }
  }

  function select(option: ModelPickerOption | undefined): void {
    if (!option) return
    // The current model settings are directly below, so clicking it need not send the same setModel again.
    // With no settings to show (no reported capacity), reselection reconfirms defaults and still submits.
    if (!fusion?.active && sameOption(option, state.selected) && state.settings && onSettingsChange) {
      if (!busy) close(true)
      return
    }
    void run('select', () => {
      if (fusion?.active) fusion.toggle()
      return onSelect(option)
    })
  }

  return (
    <ModelSelect
      anchor={anchor}
      label={panel ? titles[panel] : t('settings.modelPicker.aria')}
      options={state.options}
      isSelected={(option) => !fusion?.active && sameOption(option, state.selected)}
      onSelect={select}
      close={close}
      busy={busy}
      t={t}
      session={{
        help: !state.selected && !fusion?.active,
        detail: !!panel,
        back: () => setPanel(undefined),
        leading: fusion && {
          label: labels.name,
          selected: fusion.active,
          compactGroups: Boolean(fusion.active || fusion.pair),
          render: (buttonRef, move) => (
            <FusionPicker
              buttonRef={buttonRef}
              view={fusion}
              models={state.options}
              configure={() => enter('fusion')}
              disabled={busy || state.disabled}
              move={move}
            />
          ),
        },
        footer:
          !fusion?.active && ((state.settings && onSettingsChange) || auxiliaryAvailable) ? (
            <div className="model-picker-session">
              <Button
                className="model-picker-toggle"
                appearance="ghost"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {t('modelSettings.session')}
                <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
              </Button>
              <div className="model-picker-section-head">
                <p className="model-picker-group-title">{t('modelSettings.session')}</p>
                <span>{t('modelSettings.slots.sessionHelp')}</span>
              </div>
              {(['thinking', 'context', 'auxiliary'] as const).map((kind) => {
                const unsupported = kind === 'thinking' && noLevels
                return (
                  <Button
                    key={kind}
                    id={`model-picker-${kind}`}
                    appearance="ghost"
                    className="model-picker-nav"
                    disabled={
                      state.disabled ||
                      busy ||
                      unsupported ||
                      (kind === 'auxiliary' ? !auxiliaryAvailable : !state.settings || !onSettingsChange)
                    }
                    onClick={() => enter(kind)}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowRight' || event.key === 'Enter') {
                        event.preventDefault()
                        enter(kind)
                      }
                    }}
                  >
                    <span>{titles[kind]}</span>
                    <span className="model-picker-value">{values[kind]}</span>
                    {unsupported ? null : <Icon name="chevron-right" />}
                  </Button>
                )
              })}
            </div>
          ) : null,
      }}
    >
      {panel ? (
        <div className="model-picker-head">
          <Button
            ref={back}
            appearance="ghost"
            className="model-picker-back"
            onClick={() => setPanel(undefined)}
          >
            <Icon name="chevron-left" />
            {titles[panel]}
          </Button>
          {notes[panel] ? (
            <span className="model-picker-head-note" translate={panel === 'thinking' ? 'no' : undefined}>
              {notes[panel]}
            </span>
          ) : null}
        </div>
      ) : null}
      {panel === 'fusion' && fusion && (
        <FusionDetails
          view={fusion}
          models={state.options}
          disabled={state.disabled || busy}
          t={t}
          close={close}
          back={() => setPanel(undefined)}
        />
      )}
      {panel !== 'fusion' && !fusion?.active && state.settings && onSettingsChange ? (
        <SessionModelSettings
          key={JSON.stringify([state.selected?.route, state.selected?.id, state.settings])}
          panel={panel}
          settings={state.settings}
          t={t}
          disabled={state.disabled || busy}
          commit={(next) => run('settings', () => onSettingsChange(next))}
          close={close}
        />
      ) : null}
      <p className="model-picker-error" role="alert">
        {failure
          ? t(failure === 'select' ? 'settings.modelPicker.failed' : 'settings.modelPicker.settingsFailed')
          : ''}
      </p>
      {auxiliaryAvailable ? (
        <div hidden={panel !== 'auxiliary'}>
          <p className="model-picker-intro">{t('modelSettings.slots.sessionIntro')}</p>
          {auxiliary && onAuxiliarySelect ? (
            <SessionAuxiliaryModels
              models={state.options}
              snapshot={auxiliary}
              save={onAuxiliarySelect}
              onSaved={(slot, target) => setAuxiliary((current) => ({ ...current, [slot]: target }))}
              disabled={state.disabled || busy}
              t={t}
            />
          ) : (
            <p className="model-picker-hint" role={auxiliaryFailed ? 'alert' : 'status'}>
              {values.auxiliary}
            </p>
          )}
          <div className="model-picker-aux-footer">
            <span>{t('modelSettings.slots.sessionHelp')}</span>
            <a className="model-picker-defaults-link" href={`?${settingsAddress}`}>
              {t('modelSettings.slots.editDefaults')}
            </a>
          </div>
        </div>
      ) : null}
    </ModelSelect>
  )
}
