import { useSyncExternalStore } from 'react'

function subscribe(listener: () => void) {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}

const pageVisible = () => document.visibilityState !== 'hidden'
const serverVisible = () => true

/** A mounted preview can lose its consumer when the dock covers it or the page is hidden. */
export function useWorkspaceReadVisibility(panelVisible: boolean) {
  const visible = useSyncExternalStore(subscribe, pageVisible, serverVisible)
  return panelVisible && visible
}
