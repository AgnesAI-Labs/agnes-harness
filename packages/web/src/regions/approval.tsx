import { SlotOutlet, type SlotRegistry, SlotsProvider } from '@agnes/web-client'
import { createRegionHost, createRegionRenderer } from '@agnes/web-ui'
import { Approval, type ApprovalHandle, type ApprovalView } from '@agnes/web-units/shell'
import type { ReactElement } from 'react'
import { flushSync } from 'react-dom'
import { registerSessionApprovalPanel } from '../workbench/approval-panel.js'
import { computerApprovalPending, workbenchApproval } from '../workbench/approval-store.js'
import { APPROVAL_SLOT, type EmptyStateRegionMount } from './contracts.js'
export interface ApprovalRegionMount extends EmptyStateRegionMount, ApprovalHandle {
  render(view: ApprovalView | undefined, localSession?: string): void
}
export const APPROVAL_DSH_CHILDREN = Object.freeze({
  'conversation.approval.detail': { kind: 'single', scope: 'session' },
} as const)
export function ApprovalDshFrame({
  setHandle,
}: {
  setHandle: (value: ApprovalHandle | null) => void
}): ReactElement {
  return (
    <Approval
      ref={setHandle}
      detail={<SlotOutlet name={'conversation.approval.detail'} hideWhenEmpty={true} />}
    />
  )
}
/** Mount the component-owned approval card behind the live-region section and slot boundary. */
export function mountApprovalRegion(registry: SlotRegistry, container: HTMLElement): ApprovalRegionMount {
  const removePanel = registerSessionApprovalPanel()
  const handle = { current: null as ApprovalHandle | null }
  let view: ApprovalView | undefined
  const setHandle = (value: ApprovalHandle | null): void => {
    handle.current = value
    if (value) value.render(view)
  }
  registry.declare(APPROVAL_SLOT as string, { kind: 'single', scope: 'session-maybe' }, 'web-shell')
  const removeBuiltin = registry.register(
    {
      name: APPROVAL_SLOT as string,
      id: 'builtin-approval',
      owner: '@agnes/web-approval',
      priority: 0,
      children: APPROVAL_DSH_CHILDREN,
    },
    () => ApprovalDshFrame({ setHandle }),
  )
  container.replaceChildren()
  const root = createRegionRenderer(container)
  flushSync(() => {
    root.render(
      <SlotsProvider registry={registry}>
        <SlotOutlet name={APPROVAL_SLOT} />
      </SlotsProvider>,
    )
  })
  // The page receives only a session marker. The isolated preload owns the
  // contents of the closed shadow tree, including all decision callbacks.
  let slot: HTMLElement | undefined
  let session: string | undefined
  const reconcile = () => {
    const show = !view && session && container.dataset.computerPending === session
    if (slot && (!show || slot.dataset.computerApproval !== session)) {
      slot.remove()
      slot = undefined
    }
    if (show && !slot) {
      slot = createRegionHost(container, 'div')
      slot.dataset.computerApproval = session
    }
    container.hidden = !view && !slot
    workbenchApproval.set(view ?? (slot ? computerApprovalPending : undefined))
  }
  const observer = new MutationObserver(reconcile)
  observer.observe(container, { attributes: true, attributeFilter: ['data-computer-pending'] })
  let disposed = false
  return {
    render(next, localSession) {
      view = next
      session = next ? undefined : localSession
      if (session) container.dataset.computerSession = session
      else delete container.dataset.computerSession
      reconcile()
      if (next) container.dataset.key = next.key
      else container.removeAttribute('data-key')
      handle.current?.render(next)
    },
    focus() {
      if (slot) slot.dispatchEvent(new Event('agh-approval-focus'))
      else handle.current?.focus()
    },
    dispose() {
      if (disposed) return
      disposed = true
      observer.disconnect()
      slot?.remove()
      delete container.dataset.computerSession
      workbenchApproval.set(undefined)
      root.unmount()
      removeBuiltin()
      removePanel()
    },
  }
}
