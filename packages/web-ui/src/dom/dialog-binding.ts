/** Keep modal cancellation keyboard-accessible while its caller owns pending-state policy. */
export function bindDismissibleDialog(options: {
  dialog: HTMLDialogElement
  cancel: HTMLButtonElement
  additional: NodeListOf<HTMLButtonElement>
  canClose(): boolean
  close(): void
  restoreFocus(): void
}): void {
  const dismiss = (): void => {
    if (!options.canClose()) return
    options.close()
    options.restoreFocus()
  }
  options.cancel.addEventListener('click', dismiss)
  for (const control of options.additional) control.addEventListener('click', dismiss)
  options.dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    dismiss()
  })
  // Clicking the backdrop closes: a click on dialog itself, rather than its contents, is a backdrop click.
  options.dialog.addEventListener('click', (event) => {
    if (event.target === options.dialog) dismiss()
  })
}

/**
 * Close open, registered details elements on outside clicks. An inside click includes
 * its details element in the event's composed path.
 *
 * The process block rendered by `Turn` in `packages/web-ui/src/conversation/messages/turn.tsx`
 * uses `Disclosure`, whose summary is a native button that supports pointer and keyboard
 * activation. The turn controls the open state during and after a run. The block uses
 * Disclosure's default of leaving outside-click dismissal disabled.
 *
 * A single delegated document listener checks only elements in the document. Removing
 * an open details element does not fire `toggle`, so a per-element document listener
 * could retain a detached subtree.
 *
 * Registration is idempotent. The weak registry requires no explicit cleanup.
 */
const autoDismiss = new WeakSet<HTMLDetailsElement>()
let listening = false

export function bindAutoDismissDisclosure(details: HTMLDetailsElement): void {
  autoDismiss.add(details)
  if (listening) return
  listening = true
  document.addEventListener('click', (event) => {
    for (const open of document.querySelectorAll<HTMLDetailsElement>('details[open]')) {
      if (!autoDismiss.has(open)) continue
      if (event.composedPath().includes(open)) continue
      open.open = false
    }
  })
}
