import { workbenchNavigation, workbenchPanels } from '@agnes/web-client'
import type { WorkbenchContext } from '@agnes/web-conversation/workbench'
import { useDocumentLanguage } from '@agnes/web-ui'
import {
  ImageEditor,
  type ImageEditorSubmitPayload,
  type InlineMediaOpenDetail,
} from '@agnes/web-ui/conversation'
import { useSyncExternalStore } from 'react'

export type ImageEditorTarget = InlineMediaOpenDetail

type Listener = () => void

let currentTarget: ImageEditorTarget | undefined
const listeners = new Set<Listener>()

function notify() {
  for (const listener of listeners) listener()
}

export const imageEditorStore = {
  getSnapshot: (): ImageEditorTarget | undefined => currentTarget,
  subscribe: (listener: Listener): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  open(target: ImageEditorTarget): void {
    currentTarget = target
    notify()
  },
  close(): void {
    if (!currentTarget) return
    currentTarget = undefined
    notify()
  },
}

export type ImageEditorPanelOptions = Readonly<{
  onSubmit(payload: ImageEditorSubmitPayload): boolean
  isBusy(): boolean
}>

function collapseRightDock(): void {
  const toggle = document.querySelector<HTMLButtonElement>(
    '[data-testid="workbench-right-toggle"][aria-pressed="true"]',
  )
  toggle?.click()
}

function ImageEditorWorkbenchView({ options }: { options: ImageEditorPanelOptions }) {
  const target = useSyncExternalStore(imageEditorStore.subscribe, imageEditorStore.getSnapshot)
  const zh = useDocumentLanguage() === 'zh-CN'
  if (!target) return null
  return (
    <ImageEditor
      url={target.url}
      name={target.name}
      sha256={target.sha256}
      mime={target.mime}
      zh={zh}
      busy={options.isBusy()}
      onClose={() => {
        imageEditorStore.close()
        collapseRightDock()
      }}
      onSubmit={(payload) => {
        options.onSubmit(payload)
      }}
    />
  )
}

export function registerImageEditorPanel(options: ImageEditorPanelOptions): () => void {
  const onOpen = (event: Event) => {
    if (!(event instanceof CustomEvent)) return
    const detail = event.detail as Partial<ImageEditorTarget> | undefined
    if (!detail || typeof detail.url !== 'string' || typeof detail.sha256 !== 'string') return
    imageEditorStore.open({
      url: detail.url,
      name: typeof detail.name === 'string' && detail.name ? detail.name : 'image.png',
      sha256: detail.sha256,
      mime: typeof detail.mime === 'string' && detail.mime ? detail.mime : 'image/png',
      ...(typeof detail.sessionId === 'string' ? { sessionId: detail.sessionId } : {}),
    })
    workbenchNavigation.open('image-editor')
  }
  window.addEventListener('agnes:image-editor-open', onOpen)
  const removePanel = workbenchPanels.register({
    id: 'image-editor',
    order: 45,
    edge: 'right',
    titleKey: 'workbench.imageEditor.title',
    visibility: 'contextual',
    icon: 'sparkles',
    when: (context) => {
      const target = imageEditorStore.getSnapshot()
      if (!target) return false
      const sessionId = (context.data as WorkbenchContext | undefined)?.session?.id
      if (target.sessionId && sessionId && target.sessionId !== sessionId) return false
      return true
    },
    component: () => <ImageEditorWorkbenchView options={options} />,
  })
  return () => {
    window.removeEventListener('agnes:image-editor-open', onOpen)
    removePanel()
    imageEditorStore.close()
  }
}
