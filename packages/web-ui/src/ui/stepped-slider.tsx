import { useLayoutEffect, useRef } from 'react'

export type SteppedSliderOption<Value extends string = string> = {
  value: Value
  label: string
  valueText?: string | undefined
}

export type SteppedSliderProps<Value extends string = string> = {
  ariaLabel: string
  value: Value
  options: readonly SteppedSliderOption<Value>[]
  onChange(value: Value): void
  disabled?: boolean | undefined
  id?: string | undefined
  testId?: string | undefined
  className?: string | undefined
}

export function SteppedSlider<Value extends string = string>({
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  id,
  testId,
  className,
}: SteppedSliderProps<Value>) {
  const host = useRef<HTMLDivElement | null>(null)
  const count = options.length
  const found = options.findIndex((option) => option.value === value)
  const activeIndex = found >= 0 ? found : 0
  const maxIndex = Math.max(0, count - 1)
  const ratio = maxIndex > 0 ? activeIndex / maxIndex : 0
  const isDisabled = disabled || count < 2
  const current = options[activeIndex]

  useLayoutEffect(() => {
    host.current?.style.setProperty('--agh-slider-ratio', String(ratio))
  }, [ratio])

  const stops =
    count >= 2
      ? options
      : [
          { value: '0', label: '' },
          { value: '1', label: '' },
        ]
  return (
    <div
      ref={host}
      id={id}
      data-testid={testId}
      data-disabled={isDisabled ? 'true' : undefined}
      className={['agh-stepped-slider', className].filter(Boolean).join(' ')}
    >
      <div className="agh-stepped-slider-track">
        <div className="agh-stepped-slider-rail" aria-hidden="true">
          <span className="agh-stepped-slider-fill" />
        </div>
        <div className="agh-stepped-slider-dots" aria-hidden="true">
          {stops.map((option, index) => (
            <span key={option.value} className="agh-stepped-slider-stop">
              <span
                className="agh-stepped-slider-dot"
                data-passed={!isDisabled && index <= activeIndex ? 'true' : undefined}
                data-active={!isDisabled && index === activeIndex ? 'true' : undefined}
              />
            </span>
          ))}
        </div>
        <span className="agh-stepped-slider-thumb" aria-hidden="true" />
        <input
          type="range"
          className="agh-stepped-slider-input"
          aria-label={ariaLabel}
          aria-valuetext={current?.valueText ?? current?.label}
          min={0}
          max={maxIndex}
          step={1}
          value={activeIndex}
          disabled={isDisabled}
          onChange={(event) => {
            if (isDisabled) return
            const next = options[Number(event.currentTarget.value)]
            if (next && next.value !== value) onChange(next.value)
          }}
        />
      </div>
      {count >= 2 ? (
        <div className="agh-stepped-slider-labels">
          {options.map((option, index) => (
            <span key={option.value} className="agh-stepped-slider-label-slot">
              <button
                type="button"
                tabIndex={-1}
                disabled={isDisabled}
                data-active={!isDisabled && index === activeIndex ? 'true' : undefined}
                data-testid={testId ? `${testId}-step-${option.value}` : undefined}
                className="agh-stepped-slider-label"
                onClick={() => {
                  if (!isDisabled && option.value !== value) onChange(option.value)
                }}
              >
                {option.label}
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}
