/** The attribute on the document element that says how the user last acted. */
export const INPUT_MODALITY_ATTRIBUTE = 'data-agnes-input'

const POINTER_FOCUS_ATTRIBUTE = 'data-agnes-pointer-focus'
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn'])

/**
 * Record whether the last action came from the keyboard or a pointer, so the focus ring is drawn
 * for keyboard navigation only. `:focus-visible` alone is not enough: a control focused from
 * script after a click (a tab moved by its controller, a dialog shown again) can still match it.
 * Until the first action the attribute is absent and the ring follows `:focus-visible`.
 */
export function trackInputModality(target: Document, focusScope?: string): () => void {
  const root = target.documentElement
  let pointerFocus: Element | null = null
  let pointerScope: Element | null = null
  const markFocus = (element: Element | null) => {
    if (element === pointerFocus) return
    const scope = focusScope ? (element?.parentElement?.closest(focusScope) ?? null) : null
    pointerFocus?.removeAttribute(POINTER_FOCUS_ATTRIBUTE)
    pointerFocus = element
    pointerFocus?.setAttribute(POINTER_FOCUS_ATTRIBUTE, '')
    if (scope !== pointerScope) {
      pointerScope?.removeAttribute(POINTER_FOCUS_ATTRIBUTE)
      pointerScope = scope
      pointerScope?.setAttribute(POINTER_FOCUS_ATTRIBUTE, '')
    }
  }
  const mark = (modality: 'keyboard' | 'pointer') => {
    if (root.getAttribute(INPUT_MODALITY_ATTRIBUTE) !== modality)
      root.setAttribute(INPUT_MODALITY_ATTRIBUTE, modality)
    markFocus(modality === 'pointer' && target.activeElement !== target.body ? target.activeElement : null)
  }
  const keyboard = (event: KeyboardEvent) => {
    // A modifier on its own accompanies a click as often as it starts a shortcut.
    if (!MODIFIER_KEYS.has(event.key)) mark('keyboard')
  }
  const pointer = () => mark('pointer')
  const focus = () => {
    if (root.getAttribute(INPUT_MODALITY_ATTRIBUTE) === 'pointer') markFocus(target.activeElement)
  }
  const blur = () => markFocus(null)
  target.addEventListener('keydown', keyboard, true)
  target.addEventListener('pointerdown', pointer, true)
  target.addEventListener('focus', focus, true)
  target.addEventListener('blur', blur, true)
  return () => {
    target.removeEventListener('keydown', keyboard, true)
    target.removeEventListener('pointerdown', pointer, true)
    target.removeEventListener('focus', focus, true)
    target.removeEventListener('blur', blur, true)
    markFocus(null)
  }
}
