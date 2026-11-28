import { Tooltip as AntTooltip, type TooltipProps as AntTooltipProps } from 'antd'
import { cloneElement, type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { Kbd, type ShortcutKey } from './kbd.js'

export type TooltipProps = Omit<AntTooltipProps, 'children' | 'title' | 'open' | 'trigger' | 'disabled'> & {
  /** A function is read when the hint opens, so a control toggled outside React explains itself late. */
  title: string | (() => ReactNode)
  children?: ReactElement<{ 'aria-describedby'?: string | undefined }>
  /** Disabled native controls need a keyboard-accessible explanation. */
  disabled?: boolean | undefined
  /** The action's keyboard shortcut, shown as keycaps after the title. */
  shortcut?: readonly ShortcutKey[] | undefined
}
// Focus moved by Tab or an arrow key reveals a hint; focus a closing dialog hands back to its trigger does not.
let keyNavigation = false
if (typeof document !== 'undefined') {
  document.addEventListener(
    'keydown',
    (event) => {
      keyNavigation =
        event.key === 'Tab' || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End'
    },
    true,
  )
  document.addEventListener('pointerdown', () => (keyNavigation = false), true)
}

/** Hover waits 500ms; keyboard navigation reveals the explanation immediately. */
export function Tooltip({ title, children, disabled = false, shortcut, ...props }: TooltipProps) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const anchor = useRef<HTMLSpanElement>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(
    () => () => {
      if (hoverTimer.current !== undefined) clearTimeout(hoverTimer.current)
    },
    [],
  )
  if (!children) return null
  const text = () => (typeof title === 'function' ? title() : title)
  // A controller can enable a control after render; the hint follows the control, not the props.
  const explainsNothing = () => {
    const value = text()
    if (value === null || value === undefined || value === '') return true
    if (!disabled) return false
    const control = anchor.current?.querySelector<HTMLButtonElement>('button, input, select, textarea')
    return control ? !control.disabled : false
  }
  const clearHover = () => {
    if (hoverTimer.current !== undefined) {
      clearTimeout(hoverTimer.current)
      hoverTimer.current = undefined
    }
  }
  const reveal = (next: boolean) => {
    clearHover()
    const want = next && !explainsNothing()
    setOpen((current) => (current === want ? current : want))
  }
  const dismiss = () => {
    clearHover()
    setOpen((current) => (current ? false : current))
  }
  const startHover = () => {
    clearHover()
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = undefined
      reveal(true)
    }, 500)
  }
  const expanded =
    'aria-expanded' in children.props &&
    (children.props['aria-expanded'] === true || children.props['aria-expanded'] === 'true')
  const visible = open && !expanded
  return (
    <AntTooltip
      {...props}
      align={
        props.align ?? {
          overflow: {
            adjustX: props.autoAdjustOverflow !== false,
            adjustY: props.autoAdjustOverflow !== false,
            shiftX: props.autoAdjustOverflow !== false,
            shiftY: props.autoAdjustOverflow !== false,
            ...(typeof props.autoAdjustOverflow === 'object' ? props.autoAdjustOverflow : {}),
          },
        }
      }
      id={id}
      title={
        shortcut
          ? () => (
              <span className="agh-tooltip-shortcut">
                {text()}
                <Kbd keys={shortcut} />
              </span>
            )
          : text
      }
      open={visible}
      // Own hover/focus transitions here so rc-trigger never runs setMousePosByEvent on unrelated clicks.
      trigger={[]}
      onOpenChange={reveal}
      rootClassName={['agh-tooltip', props.rootClassName].filter(Boolean).join(' ')}
    >
      <span
        ref={anchor}
        className="agh-tooltip-anchor"
        role="group"
        tabIndex={disabled ? 0 : undefined}
        aria-label={disabled && typeof title === 'string' ? title : undefined}
        onMouseEnter={startHover}
        onMouseLeave={dismiss}
        onPointerDownCapture={dismiss}
        onFocusCapture={() => {
          if (keyNavigation) reveal(true)
        }}
        onBlurCapture={dismiss}
        onClickCapture={dismiss}
        onKeyDownCapture={(event) => {
          if (event.key === 'Escape' && open) {
            // Dismiss the hint without cancelling the surrounding modal's Escape behavior.
            dismiss()
          }
        }}
      >
        {cloneElement(children, {
          'aria-describedby':
            [children.props['aria-describedby'], visible && id].filter(Boolean).join(' ') || undefined,
        })}
      </span>
    </AntTooltip>
  )
}
