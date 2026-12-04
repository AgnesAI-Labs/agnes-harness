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

const SHA256_RE = /^[0-9a-f]{64}$/i

let currentTarget: ImageEditorTarget | undefined
let ownedBlobUrl: string | undefined
let cloneEpoch = 0
const listeners = new Set<Listener>()

function revokeOwnedBlobUrl(): void {
  if (!ownedBlobUrl) return
  try {
    globalThis.URL?.revokeObjectURL(ownedBlobUrl)
  } catch {
    // Ignore revoke errors in synthetic test environments.
  }
  ownedBlobUrl = undefined
}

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
    cloneEpoch += 1
    const epoch = cloneEpoch
    revokeOwnedBlobUrl()
    currentTarget = target
    notify()
    // Acquire an independent object URL lease so unmounting the conversation FileCard cannot
    // revoke the image underneath an open ImageEditor.
    if (
      target.url.startsWith('blob:') &&
      typeof globalThis.fetch === 'function' &&
      typeof globalThis.URL?.createObjectURL === 'function'
    ) {
      void globalThis
        .fetch(target.url)
        .then((res) => (res.ok ? res.blob() : undefined))
        .then((blob) => {
          if (!blob || epoch !== cloneEpoch || currentTarget?.sha256 !== target.sha256) return
          const leased = globalThis.URL.createObjectURL(blob)
          ownedBlobUrl = leased
          currentTarget = { ...currentTarget, url: leased }
          notify()
        })
        .catch(() => undefined)
    }
  },
  close(): void {
    cloneEpoch += 1
    revokeOwnedBlobUrl()
    if (!currentTarget) return
    currentTarget = undefined
    notify()
  },
}

export type ImageEditorPanelOptions = Readonly<{
  onSubmit(payload: ImageEditorSubmitPayload, targetSessionId?: string): boolean
  isBusy(): boolean
}>

function collapseRightDockIfEmpty(): void {
  queueMicrotask(() => {
    const otherTabs = document.querySelectorAll(
      '[data-testid^="workbench-tab-"]:not([data-testid="workbench-tab-image-editor"])',
    )
    if (otherTabs.length > 0) return
    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-testid="workbench-right-toggle"][aria-pressed="true"]',
    )
    toggle?.click()
  })
}

function ImageEditorWorkbenchView({
  options,
  activeSessionId,
}: {
  options: ImageEditorPanelOptions
  activeSessionId?: string | undefined
}) {
  const target = useSyncExternalStore(imageEditorStore.subscribe, imageEditorStore.getSnapshot)
  const zh = useDocumentLanguage() === 'zh-CN'
  if (!target) return null
  if (target.sessionId && activeSessionId !== target.sessionId) return null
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
        collapseRightDockIfEmpty()
      }}
      onSubmit={(payload) => options.onSubmit(payload, target.sessionId)}
    />
  )
}

export function registerImageEditorPanel(options: ImageEditorPanelOptions): () => void {
  const onOpen = (event: Event) => {
    if (!(event instanceof CustomEvent)) return
    const detail = event.detail as Partial<ImageEditorTarget> | undefined
    if (!detail || typeof detail.url !== 'string' || typeof detail.sha256 !== 'string') return
    const sha256 = detail.sha256.trim().toLowerCase()
    if (!detail.url.startsWith('blob:') || !SHA256_RE.test(sha256)) return
    const sessionId =
      typeof detail.sessionId === 'string' && detail.sessionId.trim() ? detail.sessionId.trim() : undefined
    imageEditorStore.open({
      url: detail.url,
      name: typeof detail.name === 'string' && detail.name ? detail.name : 'image.png',
      sha256,
      mime: typeof detail.mime === 'string' && detail.mime ? detail.mime : 'image/png',
      ...(sessionId ? { sessionId } : {}),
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
    count: {
      subscribe: imageEditorStore.subscribe,
      read: () => undefined,
    },
    when: (context) => {
      const target = imageEditorStore.getSnapshot()
      if (!target) return false
      const sessionId = (context.data as WorkbenchContext | undefined)?.session?.id
      if (target.sessionId && sessionId !== target.sessionId) return false
      return true
    },
    component: ({ context }) => {
      const activeSessionId = (context.data as WorkbenchContext | undefined)?.session?.id
      return <ImageEditorWorkbenchView options={options} activeSessionId={activeSessionId} />
    },
  })
  return () => {
    window.removeEventListener('agnes:image-editor-open', onOpen)
    removePanel()
    imageEditorStore.close()
  }
}
