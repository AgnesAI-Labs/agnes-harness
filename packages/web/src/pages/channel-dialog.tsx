import { CREDENTIALS_CHANGED, CredentialsApi } from '@agnes/resource-control-web/credentials-api'
import { homeNavigation } from '@agnes/web-client'
import { Button, ChannelIcon, Dialog, Field, Select, useDocumentLanguage } from '@agnes/web-ui'
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { channelText } from '../channels/channel-locale.js'
import { ChannelAuthFlow } from './channel-auth-flow.js'
import { type ChannelDialogRequest, channelDialogState, closeChannelDialog } from './channel-dialog-state.js'
import { channelsChanged, useChannelOverview } from './channel-model.js'
import { channelName } from './channel-name.js'
import { ChannelStatus, channelConnectionState } from './channel-presentation.js'
import { ChannelSetup } from './channel-setup.js'
import { type ManagedInstance, supportsWeChatSession } from './channel-types.js'
import { type ChannelSessionNavigation, WeChatSessionAuth } from './channel-wechat-session.js'
import { ConnectionWizard } from './channel-wizard.js'
import type { HomePageData } from './host.js'

export function ChannelDialogHost({
  data,
  navigation,
}: {
  data: HomePageData
  navigation?: ChannelSessionNavigation | undefined
}) {
  const request = useSyncExternalStore(channelDialogState.subscribe, channelDialogState.getSnapshot)
  const page = useSyncExternalStore(homeNavigation.subscribe, homeNavigation.getSnapshot)
  const pageChanged = request?.sourcePage && request.sourcePage.selection !== page
  useEffect(() => {
    if (pageChanged && channelDialogState.getSnapshot() === request) closeChannelDialog()
  }, [pageChanged, request])
  if (pageChanged) return null
  if (request?.sessionQr) {
    const { extension, sessionId, instanceId } = request.sessionQr
    return (
      <SessionQrDialog
        key={`${extension}:${sessionId}:${instanceId ?? ''}`}
        data={data}
        extension={extension}
        sessionId={sessionId}
        instanceId={instanceId}
      />
    )
  }
  return request ? (
    <ChannelDialog key={JSON.stringify(request)} data={data} request={request} navigation={navigation} />
  ) : null
}

function ChannelOverlay({
  title,
  size,
  children,
}: {
  title: string
  size: 'sm' | 'md'
  children: ReactNode
}) {
  return (
    <Dialog
      open
      size={size}
      className="channel-dialog"
      title={title}
      footer={null}
      onCancel={closeChannelDialog}
      mask={{ closable: false }}
    >
      {children}
    </Dialog>
  )
}

function SessionQrDialog({
  data,
  extension,
  sessionId,
  instanceId,
}: {
  data: HomePageData
  extension: string
  sessionId: string
  instanceId?: string | undefined
}) {
  const zh = useDocumentLanguage() === 'zh-CN'
  const bind = useMemo(() => ({ sessionId, ...(instanceId ? { instanceId } : {}) }), [sessionId, instanceId])
  const title = instanceId ? 'channel.wechat.reauthorize' : 'channel.sessionQr.link'
  return (
    <ChannelOverlay size="sm" title={channelText(title, undefined, zh ? 'zh-CN' : 'en')}>
      <div className="channel-dialog-body">
        <ChannelAuthFlow
          call={data.channelCall ?? data.call}
          extension={extension}
          mode="qr"
          zh={zh}
          bind={bind}
          onApprovalRequired={data.requestProfileApproval}
          onBound={channelsChanged}
        />
      </div>
    </ChannelOverlay>
  )
}

function ChannelDialog({
  data,
  request,
  navigation,
}: {
  data: HomePageData
  request: ChannelDialogRequest
  navigation?: ChannelSessionNavigation | undefined
}) {
  const zh = useDocumentLanguage() === 'zh-CN'
  const { overview, error, refresh } = useChannelOverview(data, true)
  const [step, setStep] = useState(1)
  const [extension, setExtension] = useState(request.extension)
  const [sessionId, setSessionId] = useState(request.sessionId ?? '')
  const [credentials, setCredentials] = useState<{ id: string; label: string }[]>([])
  const api = useMemo(() => new CredentialsApi(), [])
  useEffect(() => {
    let alive = true
    const load = () => {
      void api
        .list()
        .then((value) => {
          if (alive) setCredentials(value)
        })
        .catch(() => {})
    }
    load()
    window.addEventListener('focus', load)
    window.addEventListener(CREDENTIALS_CHANGED, load)
    const timer = setInterval(load, 5000)
    return () => {
      alive = false
      clearInterval(timer)
      window.removeEventListener('focus', load)
      window.removeEventListener(CREDENTIALS_CHANGED, load)
    }
  }, [api])
  const sessionFlow = Boolean((request.sessionId || request.rebind) && !request.dedicated)
  const usable = (item: { provider: { bindingAvailable: boolean }; error?: boolean }) =>
    (!sessionFlow || item.provider.bindingAvailable) && !item.error
  const group = overview?.channels.find((item) => item.provider.extension === extension && usable(item))
  const session = overview?.sessions.find((item) => item.sessionId === sessionId)
  const existing = group?.instances.find((item) => item.id === request.instanceId)
  const pinned = useRef<ManagedInstance>()
  if (existing) pinned.current = existing
  const selected = existing ?? pinned.current
  const editing = !!request.instanceId
  const newWeChatSession =
    group && !sessionFlow && !editing && !request.dedicated && supportsWeChatSession(group.provider)
  return (
    <ChannelOverlay
      size="md"
      title={
        editing
          ? zh
            ? '编辑机器人连接'
            : 'Edit bot connection'
          : sessionFlow
            ? zh
              ? '连接渠道'
              : 'Connect a channel'
            : newWeChatSession
              ? channelText('channel.wechat.bind', undefined, zh ? 'zh-CN' : 'en')
              : zh
                ? '添加机器人连接'
                : 'Add bot connection'
      }
    >
      <div className="channel-dialog-body">
        {!editing && (
          <ol
            className="channel-steps"
            aria-label={sessionFlow ? (zh ? '绑定步骤' : 'Binding steps') : zh ? '配置步骤' : 'Setup steps'}
          >
            {[zh ? '选择渠道' : 'Channel', zh ? '连接机器人' : 'Connection', zh ? '绑定会话' : 'Session']
              .slice(0, sessionFlow ? 3 : 2)
              .map((label, index) => (
                <li key={label} data-active={index === (!group ? 0 : step)}>
                  <span>{index + 1}</span>
                  {label}
                </li>
              ))}
          </ol>
        )}
        {error && (
          <p role="alert">
            {zh ? '无法读取渠道，请重试。' : 'Unable to load channels. Try again.'}
            <Button onClick={() => void refresh()}>{zh ? '重试' : 'Retry'}</Button>
          </p>
        )}
        {!overview && !error && <p role="status">{zh ? '正在读取渠道…' : 'Loading channels…'}</p>}
        {overview && !group && !editing && (
          <>
            <p className="channel-muted">
              {sessionFlow
                ? zh
                  ? '将当前会话连接到你使用的聊天工具。'
                  : 'Continue this session in your chat app.'
                : zh
                  ? '选择要配置的机器人渠道，无需先创建会话。'
                  : 'Choose a messaging channel to configure a bot connection.'}
            </p>
            <div className="channel-picker">
              {overview.channels.map((item) => (
                <Button
                  key={item.provider.extension}
                  className="channel-choice"
                  disabled={!usable(item)}
                  onClick={() => setExtension(item.provider.extension)}
                >
                  <ChannelIcon className="channel-glyph" icon={item.provider.manifest.icon} />
                  <span>
                    <strong>{channelName(item.provider.manifest, zh)}</strong>
                    <small>
                      {item.instances.length} {zh ? '个连接' : 'connections'}
                    </small>
                  </span>
                  <span aria-hidden="true">›</span>
                </Button>
              ))}
            </div>
            {!overview.channels.length && (
              <div className="channel-empty">
                {zh
                  ? '暂无可用渠道，请先安装并启用渠道插件。'
                  : 'Install and enable a channel plugin to get started.'}
              </div>
            )}
            {extension && (
              <p role="alert">
                {zh ? '所选渠道已不可用，请重新选择。' : 'This channel is unavailable. Choose another.'}
              </p>
            )}
          </>
        )}
        {overview && editing && (!group || !selected) && (
          <p role="alert">
            {zh
              ? '此渠道连接已不存在或暂不可用，请刷新后重试。'
              : 'This connection is missing or unavailable. Refresh and try again.'}
            <Button onClick={() => void refresh()}>{zh ? '刷新' : 'Refresh'}</Button>
          </p>
        )}
        {group && (!editing || selected) && (
          <>
            <div className="channel-selected">
              <ChannelIcon className="channel-glyph" icon={group.provider.manifest.icon} />
              <strong>{channelName(group.provider.manifest, zh)}</strong>
              {editing && selected && (
                <ChannelStatus state={channelConnectionState(selected.connection)} zh={zh} />
              )}
              {!request.instanceId && (
                <Button appearance="ghost" onClick={() => setExtension(undefined)}>
                  {zh ? '更换' : 'Change'}
                </Button>
              )}
            </div>
            {newWeChatSession && (
              <WeChatSessionAuth
                key={group.provider.extension}
                data={data}
                extension={group.provider.extension}
                zh={zh}
                navigation={navigation}
              />
            )}
            {!sessionFlow && !newWeChatSession && (
              <ConnectionWizard
                key={`${group.provider.extension}:${request.instanceId ?? ''}:${request.dedicated ? 'dedicated' : 'shared'}`}
                data={data}
                group={error ? { ...group, error: true } : group}
                existing={selected}
                initialMode={request.dedicated ? 'dedicated' : undefined}
                credentials={credentials}
                zh={zh}
                onRefresh={() => void refresh()}
              />
            )}
            {sessionFlow && (!request.sessionId || request.rebind) && (
              <Field label={zh ? '绑定到会话' : 'Session'}>
                <Select
                  aria-label={zh ? '绑定到会话' : 'Session'}
                  placeholder={zh ? '选择会话' : 'Choose a session'}
                  value={sessionId || null}
                  options={(overview?.sessions ?? [])
                    .filter((item) => !!item.cwd)
                    .map((item) => ({ value: item.sessionId, label: item.title || item.sessionId }))}
                  onChange={(id: string) => setSessionId(id)}
                />
              </Field>
            )}
            {sessionFlow && request.sessionId && !session && (
              <p role="alert">
                {zh ? '当前会话不可用，请先发送消息创建会话。' : 'Send a message to create a session first.'}
              </p>
            )}
            {sessionFlow && !sessionId && (
              <p className="channel-muted">
                {zh
                  ? '选择一个已有会话，或先返回聊天发送第一条消息。'
                  : 'Choose an existing session, or send your first message in chat.'}
              </p>
            )}
            {sessionFlow && session && (
              <ChannelSetup
                key={`${group.provider.extension}:${sessionId}:${request.instanceId ?? ''}`}
                data={data}
                group={error ? { ...group, error: true } : group}
                sessionId={sessionId}
                existing={selected}
                credentials={credentials}
                zh={zh}
                onStage={setStep}
              />
            )}
          </>
        )}
      </div>
    </ChannelOverlay>
  )
}
