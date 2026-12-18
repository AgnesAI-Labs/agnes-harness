import type { ThinkingLevel } from '@agnes/protocol'
import {
  Button,
  Icon,
  modelThinkingOptions,
  Popover,
  Select,
  SteppedSlider,
  type SteppedSliderOption,
  type Translate,
  useDocumentLanguage,
} from '@agnes/web-ui'
import { type KeyboardEvent, type Ref, useEffect, useMemo, useRef, useState } from 'react'
import type { FusionView } from './app/fusion-composer.js'
import type { FusionModel } from './app/fusion-selection.js'
import { type FusionText, fusionText } from './fusion-locale.js'
import type { ModelPickerOption } from './model-picker/types.js'

export type FusionDraft = Extract<FusionView, { kind: 'draft' }>
type Locked = Extract<FusionView, { kind: 'locked' }>
type FusionRole = 'planner' | 'worker'
type Models = readonly ModelPickerOption[]
const popupAlign = { overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true } }
const THINKING_RANK: Record<ThinkingLevel, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}
const THINKING_TICK_KEY = {
  off: 'thinkingTickOff',
  minimal: 'thinkingTickMinimal',
  low: 'thinkingTickLow',
  medium: 'thinkingTickMedium',
  high: 'thinkingTickHigh',
  xhigh: 'thinkingTickXhigh',
  max: 'thinkingTickMax',
} as const satisfies Record<ThinkingLevel, keyof FusionText>

function afterToggle(
  result: void | boolean | Promise<boolean>,
  onSuccess: () => void,
  isMounted?: () => boolean,
): void {
  if (result instanceof Promise) {
    void result.then((ok) => {
      if (ok && (!isMounted || isMounted())) onSuccess()
    })
    return
  }
  if (result !== false) onSuccess()
}

function recommendedRoleThinking(
  supported: readonly ThinkingLevel[],
  role: FusionRole,
): ThinkingLevel | null {
  const ceiling = THINKING_RANK[role === 'planner' ? 'high' : 'medium']
  let best: ThinkingLevel | null = null
  for (const level of supported) {
    if (THINKING_RANK[level] <= ceiling && (best === null || THINKING_RANK[level] > THINKING_RANK[best])) {
      best = level
    }
  }
  return best
}

function thinkingLevelLabel(level: ThinkingLevel, t?: Translate): string {
  if (!t) return level
  const option = modelThinkingOptions({ [level]: level }, t).find((item) => item.value === level)
  return option ? option.label.replace(/ · .*$/, '') : level
}

function choiceNames(models: Models, candidates: readonly FusionModel[]) {
  const entries = new Map(models.map((entry) => [`${entry.route}/${entry.id}`, entry]))
  const names = new Map<string, string>()
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const { selector } of candidates) {
    const name = entries.get(selector)?.name?.trim() || selector.slice(selector.lastIndexOf('/') + 1)
    if (seen.has(name)) duplicates.add(name)
    seen.add(name)
    names.set(selector, name)
  }
  if (duplicates.size) {
    for (const [selector, name] of names) {
      if (!duplicates.has(name)) continue
      const route = entries.get(selector)?.route ?? selector.split('/')[0]
      names.set(selector, `${name} · ${route}`)
    }
  }
  return names
}

export function shortFusionModelName(models: Models, selector: string, fallback?: string): string {
  const entry = models.find((item) => `${item.route}/${item.id}` === selector)
  return entry?.name?.trim() || fallback || selector.slice(selector.lastIndexOf('/') + 1)
}

export function fusionPairSummary(
  view: FusionDraft | Locked,
  models: Models,
  text: FusionText,
): string | undefined {
  if (!view.pair) return view.loading ? text.loading : undefined
  if (view.kind === 'locked') {
    const planner = shortFusionModelName(models, view.pair.planner)
    const worker = shortFusionModelName(models, view.pair.worker)
    return `${planner} → ${worker}`
  }
  const planner = shortFusionModelName(models, view.pair.planner.selector, view.pair.planner.model)
  const worker = shortFusionModelName(models, view.pair.worker.selector, view.pair.worker.model)
  return `${planner} → ${worker}`
}

export function fusionLabel(view: FusionDraft | Locked, text: FusionText) {
  if (!view.pair) {
    const status = view.loading
      ? text.loading
      : view.kind === 'draft' && view.insufficientModels
        ? text.insufficientModels
        : text.unavailable
    return `${text.name} · ${status}`
  }
  const planner = view.kind === 'locked' ? view.pair.planner : view.pair.planner.selector
  const worker = view.kind === 'locked' ? view.pair.worker : view.pair.worker.selector
  return `${text.name} · ${text.planner}: ${planner} · ${text.worker}: ${worker}`
}

export function LockedFusionPicker({ view, models = [] }: { view: Locked; models?: Models }) {
  const text = fusionText(useDocumentLanguage())
  const detail = fusionLabel(view, text)
  const summary = fusionPairSummary(view, models, text)
  const [open, setOpen] = useState(false)
  return (
    <Popover
      trigger={['hover', 'click']}
      placement="topRight"
      align={popupAlign}
      arrow={false}
      destroyOnHidden
      open={open}
      onOpenChange={setOpen}
      content={
        <section className="fusion-details" data-testid="fusion-locked-details" aria-label={text.locked}>
          <span className="fusion-note">{text.locked}</span>
          {view.pair ? (
            (['planner', 'worker'] as const).map((role) => {
              const selector = view.pair?.[role] ?? ''
              const display = selector ? shortFusionModelName(models, selector) : ''
              return (
                <div key={role} className="fusion-role" data-role={role}>
                  <RoleIcon role={role} />
                  <div className="fusion-role-copy">
                    <strong>{text[role]}</strong>
                    {display && display !== selector ? (
                      <>
                        <span translate="no">{display}</span>
                        <span className="fusion-note" translate="no">
                          {selector}
                        </span>
                      </>
                    ) : (
                      <span translate="no">{selector}</span>
                    )}
                  </div>
                </div>
              )
            })
          ) : (
            <span role="status">{view.loading ? text.loading : text.unavailable}</span>
          )}
        </section>
      }
    >
      <Button
        id="model"
        data-testid="fusion-locked"
        data-fusion="locked"
        htmlType="button"
        appearance="ghost"
        aria-expanded={open}
        aria-label={`${detail} · ${text.locked}`}
      >
        <Icon name="lock-keyhole" size={16} />
        <span data-model-label translate="no">
          {text.name}
        </span>
        {summary ? (
          <span data-model-level translate={view.pair ? 'no' : undefined}>
            {summary}
          </span>
        ) : null}
      </Button>
    </Popover>
  )
}

function RoleIcon({ role }: { role: FusionRole }) {
  return (
    <span className="fusion-role-icon" aria-hidden="true">
      <Icon name={role === 'planner' ? 'sparkles' : 'terminal'} size={16} />
    </span>
  )
}

function RoleSelect({
  view,
  slot: role,
  disabled,
  names,
  text,
  t,
}: {
  view: FusionDraft
  slot: FusionRole
  disabled: boolean
  names: ReadonlyMap<string, string>
  text: FusionText
  t?: Translate | undefined
}) {
  const { choices, models, pair, loading } = view
  const auto = loading ? text.loading : text.auto
  const value = choices[role] ?? (pair?.mode[role] === 'manual' ? pair[role].selector : 'auto')
  const target = pair?.[role]
  const lastSupported = useRef<readonly ThinkingLevel[]>([])
  const liveSupported = target
    ? (target.supportedThinking ?? (target.defaultThinking ? [target.defaultThinking] : []))
    : undefined
  if (liveSupported !== undefined) lastSupported.current = liveSupported
  else if (!loading) lastSupported.current = []
  const supported = liveSupported ?? (loading ? lastSupported.current : [])
  const thinkingKey = role === 'planner' ? 'plannerThinking' : 'workerThinking'
  const rawThinking = choices[thinkingKey]?.trim().toLowerCase()
  const thinkingValue =
    rawThinking && rawThinking !== 'auto' && supported.includes(rawThinking as ThinkingLevel)
      ? rawThinking
      : 'auto'
  const recommended = recommendedRoleThinking(supported, role)
  const autoSummary = recommended ? `${text.auto} → ${thinkingLevelLabel(recommended, t)}` : text.auto
  const thinkingSummary = !supported.length
    ? loading
      ? text.loading
      : text.thinkingUnsupported
    : thinkingValue === 'auto'
      ? autoSummary
      : thinkingLevelLabel(thinkingValue as ThinkingLevel, t)
  const thinkingSteps = useMemo<readonly SteppedSliderOption<string>[]>(() => {
    if (!supported.length) return []
    return [
      { value: 'auto', label: text.thinkingTickAuto, valueText: autoSummary },
      ...supported.map((level) => ({
        value: level,
        label: text[THINKING_TICK_KEY[level]],
        valueText: thinkingLevelLabel(level, t),
      })),
    ]
  }, [autoSummary, supported, t, text])
  const options = useMemo(() => {
    const other: FusionRole = role === 'planner' ? 'worker' : 'planner'
    // Auto Worker follows a new Planner; a pinned Worker must stay distinct.
    const excluded =
      role === 'worker' || pair?.mode.worker === 'manual' || (choices.worker && choices.worker !== 'auto')
        ? (pair?.[other].canonicalId ??
          models.find((model) => model.selector === choices[other])?.canonicalId)
        : undefined
    const name = target && (names.get(target.selector) ?? target.model)
    const entries = [
      {
        value: 'auto',
        label: value === 'auto' && name ? `${auto} → ${name}` : auto,
        title: value === 'auto' && target ? target.selector : auto,
      },
    ]
    for (const { selector, canonicalId } of models) {
      if (canonicalId === excluded) continue
      entries.push({ value: selector, label: names.get(selector) ?? selector, title: selector })
    }
    return entries
  }, [auto, choices, models, names, pair, role, target, value])
  return (
    <div id={`fusion-role-${role}`} className="fusion-role" data-role={role}>
      <RoleIcon role={role} />
      <div className="fusion-role-copy">
        <strong>{text[role]}</strong>
        <span className="fusion-note">{role === 'planner' ? text.plan : text.work}</span>
      </div>
      <Select<string>
        aria-label={text[role]}
        aria-description={pair?.[role].selector}
        data-testid={`fusion-${role}`}
        className="fusion-select"
        variant="filled"
        showSearch={{ optionFilterProp: ['label', 'value'] }}
        disabled={disabled || !models.length || (view.live === true && loading)}
        readOnly={loading}
        loading={loading}
        popupRender={(menu) => (
          <>
            {menu}
            {pair && (
              <span className="fusion-selection-route" translate="no">
                {pair[role].selector}
              </span>
            )}
          </>
        )}
        value={value}
        options={options}
        onSelect={(choice) => {
          lastSupported.current = []
          void view.choose(role, choice)
        }}
      />
      <div className="fusion-thinking-block">
        <div className="fusion-thinking-head">
          <span className="fusion-thinking-label">{text.thinking}</span>
          <span
            className="fusion-thinking-value"
            data-testid={`fusion-${role}-thinking-value`}
            data-unsupported={!loading && !supported.length ? 'true' : undefined}
          >
            {thinkingSummary}
          </span>
        </div>
        <SteppedSlider<string>
          ariaLabel={`${text[role]} · ${text.thinking}`}
          testId={`fusion-${role}-thinking`}
          className="fusion-thinking-slider"
          disabled={disabled || !supported.length || (view.live === true && loading)}
          value={supported.length ? thinkingValue : 'auto'}
          options={thinkingSteps}
          onChange={(level) => void view.chooseThinking?.(role, level)}
        />
      </div>
    </div>
  )
}

export function FusionDetails({
  view,
  models,
  disabled,
  t,
  close,
  back,
}: {
  view: FusionDraft
  models: Models
  disabled: boolean
  t?: Translate | undefined
  close(returnFocus: boolean): void
  back(): void
}) {
  const text = fusionText(useDocumentLanguage())
  const names = useMemo(() => choiceNames(models, view.models), [models, view.models])
  const mounted = useRef(true)
  useEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  return (
    <section
      id="fusion-models"
      className="fusion-details"
      aria-label={text.configure}
      aria-busy={view.loading}
    >
      <RoleSelect view={view} slot="planner" disabled={disabled} names={names} text={text} t={t} />
      <RoleSelect view={view} slot="worker" disabled={disabled} names={names} text={text} t={t} />
      {view.pair || view.loading ? (
        <div className="fusion-footer">
          {view.active ? (
            <Button
              appearance="ghost"
              size="small"
              htmlType="button"
              data-testid="fusion-leave"
              disabled={disabled || (view.live === true && view.loading)}
              onClick={() => afterToggle(view.toggle(), back, () => mounted.current)}
            >
              {text.leave}
            </Button>
          ) : null}
          <Button
            appearance="primary"
            size="small"
            htmlType="button"
            data-testid={view.active ? 'fusion-done' : 'fusion-enable'}
            disabled={disabled || view.loading}
            onClick={() => {
              if (!view.active) {
                afterToggle(
                  view.toggle(),
                  () => close(true),
                  () => mounted.current,
                )
                return
              }
              close(true)
            }}
          >
            {view.active ? text.done : text.enable}
          </Button>
        </div>
      ) : (
        <div className="fusion-status" role="status">
          {text.previewFailed}
          <Button htmlType="button" size="small" disabled={disabled} onClick={view.retry}>
            {text.retry}
          </Button>
          <Button
            htmlType="button"
            size="small"
            disabled={disabled}
            onClick={() => (view.active ? afterToggle(view.toggle(), back, () => mounted.current) : back())}
          >
            {text.leave}
          </Button>
        </div>
      )}
    </section>
  )
}

export function FusionPicker({
  view,
  models,
  buttonRef,
  disabled,
  configure,
  move,
}: {
  view: FusionDraft
  models: Models
  buttonRef: Ref<HTMLButtonElement>
  disabled: boolean
  configure(): void
  move(direction: 'first' | 'last'): void
}) {
  const text = fusionText(useDocumentLanguage())
  const summary = fusionPairSummary(view, models, text)
  const unavailable = !view.active && !view.pair
  const rowDisabled = disabled || unavailable || (view.live === true && view.loading)
  const subtitle = summary ?? (view.insufficientModels ? text.insufficientModels : text.summary)
  const mounted = useRef(true)
  useEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  const keys = (event: KeyboardEvent) => {
    if (rowDisabled || event.nativeEvent.isComposing) return
    if (event.key === 'ArrowRight') configure()
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp')
      move(event.key === 'ArrowDown' ? 'first' : 'last')
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  return (
    <div className="fusion-row" data-selected={view.active} data-disabled={rowDisabled ? 'true' : undefined}>
      <Button
        ref={buttonRef}
        id="model-picker-fusion"
        appearance="ghost"
        htmlType="button"
        data-testid="fusion-toggle"
        aria-label={text.toggle}
        aria-description={fusionLabel(view, text)}
        disabled={rowDisabled}
        {...(unavailable ? { disabledReason: fusionLabel(view, text) } : {})}
        onKeyDown={keys}
        onClick={() => {
          if (view.active) {
            configure()
            return
          }
          afterToggle(view.toggle(), configure, () => mounted.current)
        }}
      >
        <Icon name="route" size={16} className="fusion-mark" />
        <span className="fusion-row-copy">
          <span data-fusion-title translate="no">
            {text.name}
          </span>
          <span className="fusion-row-pair" translate={view.pair ? 'no' : undefined}>
            {subtitle}
          </span>
        </span>
        {view.active && <Icon name="check" size={16} />}
      </Button>
      <Button
        appearance="ghost"
        htmlType="button"
        data-testid="fusion-configure"
        aria-label={text.configure}
        disabled={rowDisabled}
        onKeyDown={keys}
        onClick={configure}
      >
        <Icon name="chevron-right" size={16} />
      </Button>
    </div>
  )
}
