import { Image } from 'antd'
import type { ReactNode } from 'react'
import { USER_MESSAGE_IMAGE_THUMBNAIL } from '../conversation/messages/user-message.js'
import { Button } from './button.js'
import { IconButton } from './icon-button.js'

/**
 * A draft image the person can open before sending it. antd's `Image` owns the preview layer
 * (zoom, rotate, arrows between images), the same one sent messages already use.
 */
export function AttachmentThumbnail({ src, alt }: { src: string; alt: string }) {
  return (
    <Image
      src={src}
      alt={alt}
      width={USER_MESSAGE_IMAGE_THUMBNAIL.width}
      height={USER_MESSAGE_IMAGE_THUMBNAIL.height}
    />
  )
}

/** One preview layer for a list of drafts, so the arrows step through all of them. */
export function AttachmentThumbnailGroup({ children }: { children: ReactNode }) {
  return <Image.PreviewGroup>{children}</Image.PreviewGroup>
}

/** Open full resolution assets only after a user requests a preview. */
export function ImageViewer({
  items,
  labels,
  index,
  onChange,
  onClose,
}: {
  labels: { zoomIn: string; zoomOut: string; fit: string }
  items: { src: string; alt: string }[]
  index: number
  onChange(index: number): void
  onClose(): void
}) {
  return (
    <Image.PreviewGroup
      items={items}
      styles={{ popup: { mask: { backgroundColor: 'rgb(12 16 25 / 82%)' } } }}
      preview={{
        open: true,
        current: index,
        maxScale: 4,
        actionsRender: (_, { actions, transform }) => (
          <div className="agh-viewer-tools">
            <IconButton
              label={labels.zoomOut}
              name="minus"
              disabled={transform.scale <= 1}
              onClick={actions.onZoomOut}
            />
            <Button
              appearance="ghost"
              size="small"
              title={labels.fit}
              aria-label={labels.fit}
              onClick={actions.onReset}
            >
              {Math.round(transform.scale * 100)}%
            </Button>
            <IconButton
              label={labels.zoomIn}
              name="plus"
              disabled={transform.scale >= 4}
              onClick={actions.onZoomIn}
            />
          </div>
        ),
        onChange,
        onOpenChange: (open) => {
          if (!open) onClose()
        },
      }}
    />
  )
}
