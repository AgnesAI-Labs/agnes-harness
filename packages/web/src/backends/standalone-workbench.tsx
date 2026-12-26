import { mountApplication } from '@agnes/web-ui'
import { type ComponentType, type ReactNode, useLayoutEffect } from 'react'
import { applyWorkbenchAppearance, syncWorkbenchAppearance } from './cloud-frame-appearance.js'

type WorkbenchStage = ComponentType<{ children?: ReactNode }>

function StandaloneWorkbench({ Stage, children }: { Stage: WorkbenchStage; children?: ReactNode }) {
  useLayoutEffect(syncWorkbenchAppearance, [])
  return <Stage>{children}</Stage>
}

export function mountStandaloneWorkbench(Stage: WorkbenchStage): void {
  const root = document.getElementById('app-root')
  if (!root) throw new Error('missing #app-root')
  applyWorkbenchAppearance()
  mountApplication(root, <StandaloneWorkbench Stage={Stage} />)
}
