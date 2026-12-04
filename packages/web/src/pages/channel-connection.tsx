import { withRemoteFrontend } from '@agnes/protocol'
import { Button, Disclosure, MetaText, useDocumentLanguage } from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { channelText } from '../channels/channel-locale.js'
import { openChannelDialog, openChannelPageDialog } from './channel-dialog-state.js'
import { channelsChanged } from './channel-model.js'
import { ChannelPairings } from './channel-pairing.js'
import { ChannelStatus, channelConnectionState } from './channel-presentation.js'
import { RemoveConnection } from './channel-remove.js'
import { type ChannelGroup, type ManagedInstance, supportsWeChatSession } from './channel-types.js'
import type { HomePageData } from './host.js'

const DETERMINISTIC_UNBIND_REFUSALS = new Set([
  'SEMANTIC_REJECTED',
  'ID_CONFLICT',
  'CAPABILITY_DENIED',
  'INVALID_REQUEST',
  'NOT_FOUND',
])

function refusalCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return direct
  const nested = (error as { data?: { code?: unknown } }).data?.code
  return typeof nested === 'string' ? nested : undefined
}

export function ConnectionCard({
  data,
  group,
  row,
  hidden,
}: {
  data: HomePageData
  group: ChannelGroup
  row: ManagedInstance
  hidden?: boolean
}) {
  const zh = useDocumentLanguage() === 'zh-CN'
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [message, setMessage] = useState('')
  const [pendingKey, setPendingKey] = useState<string>()
  const alive = useRef(true)
  const busyRef = useRef(false)
  const pending = useRef<{
    key: string
    commandId: string
    sessionId: string
    targetId: string
    instanceId: string
    expectedVersion: number
  }>()
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    if (
      pending.current &&
      !row.bindings.some(
        (binding) =>
          binding.sessionId === pending.current?.sessionId && binding.targetId === pending.current?.targetId,
      )
    ) {
      pending.current = undefined
      setPendingKey(undefined)
      setMessage('')
    }
  }, [row.bindings])
  const unbind = async (sessionId: string, targetId: string) => {
    if (busyRef.current) return
    const key = `${sessionId}:${targetId}`
    if (pending.current && pending.current.key !== key) return
    busyRef.current = true
    pending.current ??= {
      key,
      commandId: crypto.randomUUID(),
      sessionId,
      targetId,
      instanceId: row.id,
      expectedVersion: row.version,
    }
    setPendingKey(pending.current.key)
    setBusy(true)
    setMessage('')
    try {
      await (data.channelCall ?? data.call)('channels.sessionUnbind', {
        sessionId: pending.current.sessionId,
        extension: group.provider.extension,
        instanceId: pending.current.instanceId,
        targetId: pending.current.targetId,
        expectedVersion: pending.current.expectedVersion,
        commandId: pending.current.commandId,
      })
      pending.current = undefined
      if (alive.current) setPendingKey(undefined)
      channelsChanged()
    } catch (error) {
      const code = refusalCode(error)
      if (code && DETERMINISTIC_UNBIND_REFUSALS.has(code)) {
        pending.current = undefined
        channelsChanged()
        if (alive.current) {
          setPendingKey(undefined)
          setMessage(
            zh
              ? '连接状态已变化或操作被拒绝，已刷新状态，请核对后重试。'
              : 'Unbind could not be applied because connection state changed or the request was refused. State refreshed; review and try again.',
          )
        }
      } else if (alive.current && pending.current) {
        setMessage(
          zh
            ? '解绑未确认，请重试以核对同一次操作。'
            : 'Unbind unconfirmed. Retry to reconcile the same operation.',
        )
      }
    } finally {
      busyRef.current = false
      if (alive.current) setBusy(false)
    }
  }
  const weChatSession = supportsWeChatSession(group.provider)
  const first = row.bindings[0]
  const connectionState = channelConnectionState(row.connection)
  const reauthorize =
    weChatSession &&
    connectionState === 'auth-expired' &&
    row.bindings.length === 1 &&
    first?.state === 'active'
      ? first.sessionId
      : undefined
  const lang = zh ? 'zh-CN' : 'en'
  const title =
    row.label ||
    first?.sessionTitle ||
    row.intendedSession?.title ||
    (zh ? '尚未绑定会话' : 'No session bound')
  const workspaceSummary =
    row.workspace ||
    (row.allowedWorkspaces?.length
      ? row.allowedWorkspaces.join(', ')
      : zh
        ? '全部已授权工作区'
        : 'All authorized workspaces')
  return (
    <article className="channel-connection" data-instance-id={row.id} hidden={hidden}>
      <div className="channel-connection-summary">
        <div className="channel-connection-identity">
          <div className="channel-connection-title">
            {first ? (
              <a
                href={withRemoteFrontend(`?session=${encodeURIComponent(first.sessionId)}`, location.href)}
                title={title}
              >
                {title}
              </a>
            ) : (
              <strong title={title}>{title}</strong>
            )}
            {row.mode && (
              <MetaText>
                {row.mode === 'dedicated' ? (zh ? '专用' : 'Dedicated') : zh ? '共享' : 'Shared'}
              </MetaText>
            )}
            {row.bindings.length > 1 && (
              <span className="channel-count" title={zh ? '绑定会话数' : 'Bound sessions'}>
                +{row.bindings.length - 1}
              </span>
            )}
          </div>
          <div className="channel-connection-peer">
            {first ? (
              <>
                <span title={first.label}>{first.label}</span>
                <span className="channel-sharing" data-active={first.state === 'active'}>
                  {first.state === 'active'
                    ? zh
                      ? '同步中'
                      : 'Sharing'
                    : zh
                      ? '待确认'
                      : 'Needs confirmation'}
                </span>
              </>
            ) : (
              <>
                <span>{zh ? '待绑定聊天对象' : 'No chat bound'}</span>
                <code title={row.id}>{row.id}</code>
              </>
            )}
            {row.unavailable && <span>{zh ? '部分绑定不可访问' : 'Some bindings unavailable'}</span>}
            {row.statusUnavailable && <span>{zh ? '状态暂不可用' : 'Status unavailable'}</span>}
            {row.recovery && (
              <span>{zh ? '启动失败，可删除实例' : 'Startup failed; instance can be deleted'}</span>
            )}
            {connectionState === 'degraded' && (
              <span>{channelText('channel.status.degradedHint', undefined, lang)}</span>
            )}
            {connectionState === 'auth-expired' && (
              <span data-testid="channel-auth-expired-hint">
                {channelText('channel.status.authExpiredHint', undefined, lang)}
              </span>
            )}
          </div>
          {first && (
            <Button
              size="small"
              appearance="link"
              href={withRemoteFrontend(`?session=${encodeURIComponent(first.sessionId)}`, location.href)}
            >
              {channelText('channel.connection.enter', undefined, lang)}
            </Button>
          )}
        </div>
        <ChannelStatus state={connectionState} zh={zh} />
        <Button
          size="small"
          disabled={busy || removing || !!pendingKey || row.unavailable}
          onClick={() => {
            const extension = group.provider.extension
            if (reauthorize) {
              openChannelPageDialog({ sessionQr: { extension, sessionId: reauthorize, instanceId: row.id } })
            } else openChannelDialog({ extension, instanceId: row.id })
          }}
        >
          {connectionState === 'auth-expired'
            ? channelText(
                reauthorize ? 'channel.wechat.reauthorize' : 'channel.status.reauthenticate',
                undefined,
                lang,
              )
            : zh
              ? weChatSession
                ? '管理连接'
                : '配置与绑定'
              : 'Manage connection'}
        </Button>
      </div>
      <Disclosure
        className="channel-connection-details"
        variant="plain"
        summary={zh ? '详情' : 'Details'}
        summaryProps={{
          'aria-label': `${zh ? '连接详情' : 'Connection details'}: ${title}`,
          title: zh ? '展开或收起连接详情' : 'Show or hide connection details',
        }}
      >
        <div className="channel-connection-expanded">
          <dl className="channel-connection-meta">
            <div>
              <dt>{zh ? '实例标识' : 'Instance'}</dt>
              <dd>
                <code>{row.id}</code>
              </dd>
            </div>
            <div>
              <dt>{zh ? '工作区' : 'Workspace'}</dt>
              <dd>{workspaceSummary}</dd>
            </div>
          </dl>
          {row.bindings.map((binding) => {
            const bindingKey = `${binding.sessionId}:${binding.targetId}`
            return (
              <div className="channel-binding-detail" key={bindingKey}>
                <div>
                  <a
                    href={withRemoteFrontend(
                      `?session=${encodeURIComponent(binding.sessionId)}`,
                      location.href,
                    )}
                  >
                    {binding.sessionTitle}
                  </a>
                  <span>
                    {binding.label} ·{' '}
                    {binding.state === 'active'
                      ? zh
                        ? '同步中'
                        : 'Sharing new messages'
                      : zh
                        ? '等待确认，尚未同步'
                        : 'Waiting for confirmation'}
                  </span>
                </div>
                <Button
                  appearance="ghost"
                  size="small"
                  disabled={
                    busy || removing || row.unavailable || (!!pendingKey && pendingKey !== bindingKey)
                  }
                  onClick={() => void unbind(binding.sessionId, binding.targetId)}
                >
                  {zh ? '解绑' : 'Unbind'}
                </Button>
              </div>
            )
          })}
          <ChannelPairings
            data={data}
            group={group}
            row={row}
            zh={zh}
            disabled={busy || removing || row.unavailable || row.statusUnavailable === true}
          />
          <div className="channel-card-actions">
            {!weChatSession && (
              <Button
                size="small"
                appearance="ghost"
                disabled={
                  busy || removing || !!pendingKey || row.unavailable || !group.provider.bindingAvailable
                }
                onClick={() =>
                  openChannelDialog({ extension: group.provider.extension, instanceId: row.id, rebind: true })
                }
              >
                {zh ? '换绑会话' : 'Move to session'}
              </Button>
            )}
            <RemoveConnection
              data={data}
              group={group}
              row={row}
              zh={zh}
              onPending={setRemoving}
              disabled={
                busy ||
                !!pendingKey ||
                row.unavailable ||
                row.statusUnavailable === true ||
                !!group.error ||
                !group.configurationRevision
              }
            />
          </div>
          {row.unavailable && (
            <p className="channel-muted">
              {zh
                ? '此连接包含不可访问的绑定，暂不能修改。'
                : 'This connection contains an inaccessible binding and cannot be edited.'}
            </p>
          )}
          {row.statusUnavailable && (
            <p className="channel-muted">
              {zh
                ? '暂时无法核对实例状态；这不表示存在不可访问的绑定。请刷新或恢复渠道服务后重试。'
                : 'Instance status cannot be checked. This does not imply inaccessible bindings. Refresh or recover the channel service.'}
            </p>
          )}
        </div>
      </Disclosure>
      {message && (
        <div className="channel-connection-error" role="alert">
          <p>{message}</p>
          {pendingKey && !busy && pending.current && (
            <div className="channel-card-actions">
              <Button
                size="small"
                appearance="primary"
                data-testid="channel-unbind-retry"
                disabled={removing || row.unavailable}
                onClick={() => {
                  if (pending.current) void unbind(pending.current.sessionId, pending.current.targetId)
                }}
              >
                {zh ? '重试解绑' : 'Retry unbind'}
              </Button>
              <Button
                size="small"
                appearance="ghost"
                data-testid="channel-unbind-cancel"
                onClick={() => {
                  pending.current = undefined
                  setPendingKey(undefined)
                  setMessage('')
                  channelsChanged()
                }}
              >
                {zh ? '取消等待' : 'Cancel'}
              </Button>
            </div>
          )}
        </div>
      )}
    </article>
  )
}
