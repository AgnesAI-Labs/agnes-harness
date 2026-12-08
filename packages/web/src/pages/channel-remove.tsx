import type { ProfileServiceReceipt } from '@agnes/protocol'
import { Button, ConfirmDialog, CopyableValue } from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { channelsChanged } from './channel-model.js'
import type { ChannelGroup, ManagedInstance } from './channel-types.js'
import type { HomePageData } from './host.js'

/** Removal is a reviewed configuration change; the backend owns the merge and cleanup. */
export function RemoveConnection({
  data,
  group,
  row,
  zh,
  disabled,
  onPending,
}: {
  data: HomePageData
  group: ChannelGroup
  row: ManagedInstance
  zh: boolean
  disabled: boolean
  onPending(value: boolean): void
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [pending, setPending] = useState<Record<string, unknown>>()
  const operation = useRef<Record<string, unknown>>()
  const inFlight = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const remove = async () => {
    if (inFlight.current) return
    inFlight.current = true
    const input = operation.current ?? {
      extension: group.provider.extension,
      instanceId: row.id,
      configurationRevision: group.configurationRevision,
      expectedVersion: row.version,
      operationId: crypto.randomUUID(),
    }
    operation.current = input
    setPending(input)
    onPending(true)
    setBusy(true)
    setMessage('')
    try {
      const { receipt } = await (data.channelCall ?? data.call)<{ receipt: ProfileServiceReceipt }>(
        'channels.remove',
        input,
      )
      if (!alive.current) return
      if (receipt.state === 'completed') {
        operation.current = undefined
        setPending(undefined)
        onPending(false)
        setOpen(false)
        channelsChanged()
      } else if (receipt.state === 'approval-required') {
        data.requestProfileApproval?.(receipt)
        setMessage(
          zh ? '请完成原生审批，再点击“继续解绑”。' : 'Complete native approval, then Continue unbinding.',
        )
      } else if (receipt.state === 'refused' || receipt.state === 'cancelled') {
        operation.current = undefined
        setPending(undefined)
        onPending(false)
        setMessage(
          zh
            ? '解绑未获批准，机器人连接已保留。'
            : 'Unbinding was not approved. The bot connection was kept.',
        )
      } else {
        setMessage(
          zh
            ? '解绑结果尚未确认，请继续核对同一次操作。'
            : 'Unbinding is unconfirmed. Continue reconciling the same operation.',
        )
      }
    } catch (error) {
      if (!alive.current) return
      if ((error as { code?: string } | undefined)?.code === 'REVISION_CONFLICT') {
        operation.current = undefined
        setPending(undefined)
        onPending(false)
        channelsChanged()
        setMessage(
          zh
            ? '连接已变更。请核对最新状态后重新确认。'
            : 'The connection changed. Review its current state and confirm again.',
        )
      } else {
        setMessage(
          zh ? '解绑未确认，可继续核对同一次操作。' : 'Unbinding is unconfirmed. Retry the same operation.',
        )
      }
    } finally {
      inFlight.current = false
      if (alive.current) setBusy(false)
    }
  }
  return (
    <>
      <Button
        size="small"
        appearance="ghost"
        danger
        disabled={busy || (disabled && !pending)}
        onClick={() => setOpen(true)}
      >
        {pending ? (zh ? '继续解绑' : 'Continue unbinding') : zh ? '解绑机器人' : 'Unbind bot'}
      </Button>
      <ConfirmDialog
        open={open}
        title={zh ? '解绑机器人' : 'Unbind bot'}
        destructive
        busy={busy}
        confirmDisabled={disabled && !pending}
        confirmLabel={pending ? (zh ? '继续解绑' : 'Continue unbinding') : zh ? '解绑机器人' : 'Unbind bot'}
        cancelLabel={zh ? '取消' : 'Cancel'}
        onConfirm={() => void remove()}
        onCancel={() => setOpen(false)}
      >
        <p>
          {zh
            ? '解绑会断开整个机器人连接，停止该连接下所有会话及服务的消息转发。已有会话和已保存的凭据会保留。'
            : 'Unbinding disconnects the bot and stops forwarding for every conversation or service using this connection. Existing conversations and saved credentials are kept.'}
        </p>
        <CopyableValue value={row.id} label={zh ? '实例 ID' : 'Instance ID'} />
        {message && <p role="status">{message}</p>}
      </ConfirmDialog>
    </>
  )
}
