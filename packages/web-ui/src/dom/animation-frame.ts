/** Check at the scheduling point so callers can use their fallback when the document is hidden. */
export function canUseVisibleAnimationFrame(): boolean {
  return (
    typeof requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    typeof navigator === 'object' &&
    !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
    document.visibilityState !== 'hidden' &&
    /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
  )
}
