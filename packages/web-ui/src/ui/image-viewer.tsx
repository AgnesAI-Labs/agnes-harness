import { Image } from 'antd'
import { Button } from './button.js'
import { IconButton } from './icon-button.js'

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
