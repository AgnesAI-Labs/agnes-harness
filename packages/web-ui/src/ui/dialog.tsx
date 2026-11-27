import { Modal as AntModal, type ModalProps as AntModalProps } from 'antd'
import { useCallback, useEffect, useRef } from 'react'
import { useEscapeCompositionLock, useOverlayFocus, useReducedMotion } from './overlay.js'
import { SheetHandle } from './sheet-handle.js'

export type DialogProps = AntModalProps & { size?: 'sm' | 'md' | 'lg' }

export function Dialog({ className, size = 'md', ...props }: DialogProps) {
  const restore = useOverlayFocus(props.open === true, false)
  const returnFocus = useRef<(() => void) | undefined>()
  if (props.open) returnFocus.current = restore
  const restoreFocus = useCallback(() => {
    returnFocus.current?.()
    returnFocus.current = undefined
  }, [])
  useEffect(() => {
    if (props.open || !returnFocus.current) return
    // Some hosts suppress the motion completion event, including when styles are absent.
    const fallback = setTimeout(restoreFocus, 260)
    return () => clearTimeout(fallback)
  }, [props.open, restoreFocus])
  useEffect(
    () => () => {
      const pending = returnFocus.current
      queueMicrotask(() => pending?.())
    },
    [],
  )
  const reduce = useReducedMotion()
  const compositionLocked = useEscapeCompositionLock()
  const classes = ['agnes-ui-dialog', 'agh-dialog', `agh-dialog--${size}`, className]
    .filter(Boolean)
    .join(' ')
  // Keep confirmations inside the caller's native dialog top layer.
  return (
    <AntModal
      getContainer={false}
      width={{ sm: 420, md: 560, lg: 720 }[size]}
      keyboard
      focusable={{ trap: true, focusTriggerAfterClose: false }}
      {...props}
      afterOpenChange={(open) => {
        if (!open) restoreFocus()
        props.afterOpenChange?.(open)
      }}
      wrapProps={{
        ...props.wrapProps,
        ...(!props.open ? { inert: '', 'aria-hidden': true } : {}),
        onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
          props.wrapProps?.onKeyDown?.(event)
          if (
            event.key !== 'Escape' ||
            event.defaultPrevented ||
            compositionLocked(event.nativeEvent) ||
            props.open !== true ||
            props.keyboard === false
          )
            return
          const target = event.target as Element
          // Closed popups can retain antd's global Escape stack during their exit motion.
          // The modal containing keyboard focus owns an unconsumed Escape immediately.
          if (target.closest('[role="dialog"]') !== event.currentTarget.querySelector('[role="dialog"]'))
            return
          event.preventDefault()
          event.stopPropagation()
          props.onCancel?.(event)
        },
      }}
      {...(reduce ? { transitionName: '', maskTransitionName: '' } : {})}
      className={classes}
      modalRender={(node) => (
        <>
          {props.closable !== false && (
            <SheetHandle
              onDismiss={(event) => {
                event.preventDefault()
                props.onCancel?.(event)
              }}
            />
          )}
          {props.modalRender ? props.modalRender(node) : node}
        </>
      )}
      onCancel={(event) => {
        if (props.open !== true) return
        event.preventDefault()
        props.onCancel?.(event)
      }}
    />
  )
}
