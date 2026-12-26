import { Button, Icon, Tooltip } from '@agnes/web-ui'
import type { ReactNode } from 'react'
import type { ComposerView } from './contracts.js'

export function ComposerSendControls({
  view,
  onCancel,
  beforeSend,
}: {
  view: Pick<ComposerView, 'cancel' | 'hint' | 'readOnly' | 'send'>
  onCancel(): void
  beforeSend?: ReactNode
}) {
  return (
    <>
      <Button
        data-testid="composer-cancel"
        id="cancel"
        appearance="secondary"
        htmlType="button"
        hidden={view.cancel.hidden}
        disabled={view.cancel.disabled}
        aria-label={view.cancel.label}
        title={view.cancel.label}
        onClick={onCancel}
      >
        <span className="visually-hidden">{view.cancel.label}</span>
      </Button>
      {!view.readOnly && beforeSend}
      <Tooltip
        title={view.hint.kind === 'shortcut' ? view.hint.text : view.send.title}
        disabled={view.send.disabled && !view.readOnly}
        placement="top"
        align={{
          offset: [0, -6],
          overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true },
        }}
      >
        <Button
          id="send"
          hidden={view.readOnly}
          appearance="primary"
          htmlType="submit"
          disabled={view.send.disabled}
          data-mode={view.send.mode}
          aria-label={view.send.label}
        >
          <span className="visually-hidden">{view.send.label}</span>
          <Icon name="arrow-up" size={18} />
        </Button>
      </Tooltip>
    </>
  )
}
