import type { ChannelAuthAccountMeta, ProfileServiceReceipt } from '@agnes/protocol'
import { Button, Field, Segmented, Select, SettingsInput } from '@agnes/web-ui'
import { useEffect, useId, useRef, useState } from 'react'
import {
  type ChannelAuthCompletedPayload,
  type ChannelAuthMode,
  ChannelAuthSection,
  defaultAuthMode,
} from './channel-auth-flow.js'
import { closeChannelDialog } from './channel-dialog-state.js'
import { type CredentialResolver, InstanceForm } from './channel-instance.js'
import { channelsChanged, useApprovalAutoResume } from './channel-model.js'
import type { ChannelGroup, DedicatedContext, Instance, ManagedInstance } from './channel-types.js'
import type { HomePageData } from './host.js'

const SECRET_REF = /^secret:\/\/[a-z0-9-]+\/[a-z0-9._-]+$/

/** Fixed outcome notices: [zh-CN, en]. */
const NOTICES = {
  workspaces: ['无法读取工作区，请重新打开重试。', 'Unable to read workspaces. Reopen to retry.'],
  credentials: ['请选择或填写所有必需的凭据。', 'Choose or enter every required credential.'],
  workspaceRequired: ['请选择一个工作区。', 'Choose a workspace first.'],
  autoCreateRequired: [
    '自动创建会话策略需要同时填写允许的用户 ID 与默认工作区。',
    'Auto-create requires both allowed user IDs and a default workspace.',
  ],
  approval: [
    '等待原生审批，批准后将自动继续保存；也可以手动点击下方按钮重试。',
    'Waiting for native approval. Saving will resume automatically once approved, or continue below.',
  ],
  conflict: [
    '连接配置已在别处更改，本次未保存任何内容。请核对后重新保存。',
    'Connections changed elsewhere. Nothing was saved; review and try again.',
  ],
  notSaved: ['连接未保存，请检查配置及审批结果。', 'Connection was not saved. Check settings and approval.'],
  unconfirmed: [
    '操作尚未确认，请继续核对同一次操作。',
    'Operation unconfirmed. Continue to reconcile this operation.',
  ],
  refused: [
    '无法按当前设置保存连接（例如工作区或凭据已变化），本次未保存。请核对后重试。',
    'This connection cannot be saved with these settings (a workspace or credential may have changed). Nothing was saved; review and try again.',
  ],
  maybeSaved: [
    '这个连接可能已由之前未确认的尝试保存，请在连接列表中查看后再决定是否重试。',
    'An earlier unconfirmed attempt may already have saved this connection. Check the connection list before trying again.',
  ],
  lost: [
    '连接未确认。可继续重试同一次操作，或重新读取后重新开始。',
    'Connection unconfirmed. Continue to retry this operation, or start over with a fresh read.',
  ],
} as const

function initialInstance(existing?: ManagedInstance, initialMode?: 'shared' | 'dedicated'): Instance {
  return existing
    ? {
        id: existing.id,
        ...(existing.label !== undefined ? { label: existing.label } : {}),
        mode: existing.mode ?? 'shared',
        ...(existing.allowedWorkspaces ? { allowedWorkspaces: existing.allowedWorkspaces } : {}),
        unboundPolicy: existing.unboundPolicy ?? 'silent',
        ...(existing.workspace !== undefined ? { workspace: existing.workspace } : {}),
        ...(existing.agent !== undefined ? { agent: existing.agent } : {}),
        credentialRefs: { ...existing.credentialRefs },
        config: existing.config ?? {},
        allowFrom: [...existing.allowFrom],
        requireMention: existing.requireMention,
      }
    : {
        id: '',
        label: '',
        mode: initialMode ?? 'shared',
        unboundPolicy: 'silent',
        credentialRefs: {},
        config: {},
        allowFrom: [],
        requireMention: true,
      }
}

/**
 * Unified Profile-level bot connection wizard. Creates standalone `bot-*` instances and updates
 * existing `bot-*`, `s-*`, and `d-*` instances via `channels.configureConnection` with no session required.
 */
export function ConnectionWizard({
  data,
  group,
  existing,
  initialMode,
  credentials,
  zh,
  onRefresh,
}: {
  data: HomePageData
  group: ChannelGroup
  existing?: ManagedInstance | undefined
  initialMode?: 'shared' | 'dedicated' | undefined
  credentials: { id: string; label: string }[]
  zh: boolean
  onRefresh(): void
}) {
  const call = data.channelCall ?? data.call
  const id = useId()
  const [value, setValue] = useState<Instance>(() => initialInstance(existing, initialMode))
  const [context, setContext] = useState<DedicatedContext>()
  const [pending, setPending] = useState<Record<string, unknown>>()
  const [awaitingApproval, setAwaitingApproval] = useState(false)
  const [decisionId, setDecisionId] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [savedId, setSavedId] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [restarted, setRestarted] = useState(false)
  const [message, setMessage] = useState('')
  const [authMode, setAuthMode] = useState<ChannelAuthMode>(() =>
    defaultAuthMode(group.provider, Boolean(existing)),
  )
  const [authCompletedMeta, setAuthCompletedMeta] = useState<ChannelAuthAccountMeta | null | undefined>()
  const alive = useRef(false)
  const busyRef = useRef(false)
  const queuedResume = useRef(false)
  const resolveCredentials = useRef<CredentialResolver>()
  const say = (key: keyof typeof NOTICES) => setMessage(NOTICES[key][zh ? 0 : 1])

  const mode = value.mode ?? 'shared'
  const unboundPolicy = value.unboundPolicy ?? 'silent'
  const needsWorkspaceContext = mode === 'dedicated' || unboundPolicy === 'auto-create'

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    if (!needsWorkspaceContext || context) return
    let current = true
    void call<DedicatedContext>('channels.dedicatedContext', { extension: group.provider.extension })
      .then((result) => {
        if (!current) return
        setContext(result)
        setValue((previous) => {
          const nextWorkspace = previous.workspace || result.workspaces[0]?.path
          const nextAgent = previous.agent || result.agent
          return {
            ...previous,
            ...(nextWorkspace ? { workspace: nextWorkspace } : {}),
            ...(nextAgent ? { agent: nextAgent } : {}),
          }
        })
      })
      .catch(() => {
        if (current) setMessage(NOTICES.workspaces[zh ? 0 : 1])
      })
    return () => {
      current = false
    }
  }, [call, context, group.provider.extension, needsWorkspaceContext, zh])

  const clearPending = () => {
    setPending(undefined)
    setAwaitingApproval(false)
    setDecisionId(undefined)
    queuedResume.current = false
  }

  const save = async (automatic = false) => {
    if (!group.configurationRevision) return
    if (busyRef.current) {
      if (automatic) queuedResume.current = true
      return
    }
    busyRef.current = true
    setBusy(true)
    setFailed(false)
    if (!automatic) setMessage('')
    let input = pending
    let autoRun = automatic
    try {
      while (alive.current) {
        if (!input) {
          const resolvedRefs = resolveCredentials.current
            ? await resolveCredentials.current()
            : value.credentialRefs
          if (!alive.current || !resolvedRefs) return
          const missing = group.provider.manifest.credentials.required.some(
            (key) => !resolvedRefs[key] || !SECRET_REF.test(resolvedRefs[key]),
          )
          const invalidRef = Object.values(resolvedRefs).some((ref) => !SECRET_REF.test(ref))
          if (missing || invalidRef) {
            say('credentials')
            return
          }
          if (mode === 'dedicated' && !value.workspace) {
            say('workspaceRequired')
            return
          }
          if (unboundPolicy === 'auto-create' && (!value.allowFrom.length || !value.workspace)) {
            say('autoCreateRequired')
            return
          }
          const trimmedLabel = value.label?.trim()
          input = {
            extension: group.provider.extension,
            ...(existing ? { instanceId: existing.id } : {}),
            ...(trimmedLabel ? { label: trimmedLabel } : {}),
            mode,
            unboundPolicy,
            ...(mode === 'shared' && value.allowedWorkspaces?.length
              ? { allowedWorkspaces: value.allowedWorkspaces }
              : {}),
            ...(needsWorkspaceContext && value.workspace ? { workspace: value.workspace } : {}),
            ...(needsWorkspaceContext && (value.agent || context?.agent)
              ? { agent: value.agent || context?.agent }
              : {}),
            credentialRefs: resolvedRefs,
            config: value.config ?? {},
            allowFrom: value.allowFrom,
            requireMention: value.requireMention,
            configurationRevision: group.configurationRevision,
            operationId: crypto.randomUUID(),
          }
          setPending(input)
        }
        const result = await call<{ receipt: ProfileServiceReceipt; instanceId: string }>(
          'channels.configureConnection',
          input,
        )
        if (!alive.current) return
        const { receipt } = result
        if (receipt.state === 'completed') {
          clearPending()
          setSavedId(result.instanceId || existing?.id || '')
          channelsChanged()
          return
        }
        if (receipt.state === 'approval-required') {
          setAwaitingApproval(true)
          setDecisionId(receipt.decision?.id)
          if (!autoRun) data.requestProfileApproval?.(receipt)
          say('approval')
          if (queuedResume.current) {
            queuedResume.current = false
            autoRun = true
            continue
          }
          return
        }
        if (receipt.state === 'refused' && receipt.code === 'REVISION_CONFLICT') {
          clearPending()
          onRefresh()
          say(restarted ? 'maybeSaved' : 'conflict')
          return
        }
        if (['refused', 'cancelled'].includes(receipt.state)) {
          clearPending()
          say('notSaved')
          return
        }
        setAwaitingApproval(false)
        say('unconfirmed')
        return
      }
    } catch (error) {
      if (!alive.current) return
      if ((error as { code?: unknown }).code === 'CHANNEL_REFUSED') {
        clearPending()
        onRefresh()
        say((error as { reason?: unknown }).reason === 'exists' ? 'maybeSaved' : 'refused')
      } else {
        setFailed(true)
        setAwaitingApproval(false)
        say('lost')
      }
    } finally {
      busyRef.current = false
      queuedResume.current = false
      if (alive.current) setBusy(false)
    }
  }

  useApprovalAutoResume(awaitingApproval && !!pending, decisionId, () => {
    void save(true)
  })

  if (savedId !== undefined) {
    return (
      <>
        <p role="status" className="channel-notice">
          {existing
            ? zh
              ? '机器人连接已更新。非凭据变更不会影响现有会话绑定。'
              : 'Bot connection updated. Non-credential edits preserve existing session bindings.'
            : mode === 'dedicated'
              ? zh
                ? '专用连接已创建，未绑定任何会话。需要独占整个连接的应用现在可以按实例 ID 选择它。'
                : 'Dedicated connection created. No session is bound to it; an app that uses a whole connection can select it by instance ID now.'
              : zh
                ? '机器人连接已创建。你可以在任意会话顶部将对话绑定到此连接。'
                : 'Bot connection created. Attach any conversation to it from the conversation header.'}
        </p>
        {savedId && (
          <p className="channel-muted">
            {zh ? '实例 ID：' : 'Instance ID: '}
            <code>{savedId}</code>
          </p>
        )}
        <div className="channel-dialog-footer">
          <span />
          <Button appearance="primary" onClick={closeChannelDialog}>
            {zh ? '完成' : 'Done'}
          </Button>
        </div>
      </>
    )
  }

  const selectedWorkspace = context?.workspaces.find((item) => item.path === value.workspace)
  const locked = busy || !!pending

  const handleAuthCompleted = ({ credentialRefs, accountMeta }: ChannelAuthCompletedPayload) => {
    setAuthCompletedMeta(accountMeta ?? null)
    setValue((previous) => ({
      ...previous,
      credentialRefs: { ...previous.credentialRefs, ...credentialRefs },
      ...(!previous.label?.trim() && accountMeta?.displayName ? { label: accountMeta.displayName } : {}),
    }))
    setMessage('')
  }

  return (
    <>
      <Field label={zh ? '连接名称' : 'Connection name'} optional htmlFor={`${id}-label`}>
        <SettingsInput
          id={`${id}-label`}
          data-testid="channel-connection-label"
          maxLength={128}
          disabled={locked}
          placeholder={zh ? '例如：研发团队机器人' : 'e.g. Engineering Bot'}
          value={value.label ?? ''}
          onChange={(event) => setValue((previous) => ({ ...previous, label: event.target.value }))}
        />
      </Field>
      <div className="channel-mode-section">
        <Field label={zh ? '连接模式' : 'Connection mode'}>
          <Segmented
            label={zh ? '连接模式' : 'Connection mode'}
            value={mode}
            disabled={locked}
            options={[
              { value: 'shared', label: zh ? '共享' : 'Shared', testId: 'channel-mode-shared' },
              { value: 'dedicated', label: zh ? '专用' : 'Dedicated', testId: 'channel-mode-dedicated' },
            ]}
            onChange={(next) =>
              setValue((previous) => ({
                ...previous,
                mode: next,
                ...(next === 'shared' ? { unboundPolicy: previous.unboundPolicy ?? 'silent' } : {}),
              }))
            }
          />
        </Field>
        <p className="channel-muted">
          {mode === 'dedicated'
            ? zh
              ? '专用模式：不绑定单个对话，供需要独占整条连接的工作区应用使用。'
              : 'Dedicated: reserved for a workspace app without individual session bindings.'
            : zh
              ? '共享模式：一个机器人可按需绑定到多个会话，无需绑定固定工作区。'
              : 'Shared: one bot can serve multiple conversations across authorized workspaces.'}
        </p>
        {mode === 'shared' && (
          <Field label={zh ? '未绑定消息处理' : 'Unbound messages'} htmlFor={`${id}-unbound`}>
            <Select
              id={`${id}-unbound`}
              aria-label={zh ? '未绑定消息处理' : 'Unbound messages'}
              disabled={locked}
              value={unboundPolicy}
              options={[
                { value: 'silent', label: zh ? '静默忽略（默认）' : 'Ignore silently (default)' },
                { value: 'guide', label: zh ? '发送绑定引导提示' : 'Send binding guidance' },
                {
                  value: 'auto-create',
                  label: zh
                    ? '自动创建新会话（需设置允许用户和默认工作区）'
                    : 'Auto-create session (requires allowlist & workspace)',
                },
              ]}
              onChange={(next: 'silent' | 'guide' | 'auto-create') =>
                setValue((previous) => ({ ...previous, unboundPolicy: next }))
              }
            />
          </Field>
        )}
        {needsWorkspaceContext && context && (
          <div className="channel-session-summary">
            <Field label={zh ? '工作区' : 'Workspace'} htmlFor={`${id}-workspace`}>
              <Select
                id={`${id}-workspace`}
                aria-label={zh ? '工作区' : 'Workspace'}
                disabled={locked}
                placeholder={zh ? '选择工作区' : 'Choose a workspace'}
                value={value.workspace ?? null}
                options={context.workspaces.map((item) => ({ value: item.path, label: item.name }))}
                onChange={(next: string) => setValue((previous) => ({ ...previous, workspace: next }))}
              />
            </Field>
            {selectedWorkspace && <span title={selectedWorkspace.path}>{selectedWorkspace.path}</span>}
            <span>{context.agentTitle[zh ? 'zh-CN' : 'en']}</span>
          </div>
        )}
        {needsWorkspaceContext && context && !context.workspaces.length && (
          <p role="alert">
            {zh ? '没有可用的工作区，请先添加工作区。' : 'No workspace is available. Add a workspace first.'}
          </p>
        )}
      </div>
      <ChannelAuthSection
        call={call}
        provider={group.provider}
        config={value.config}
        authMode={authMode}
        completedMeta={authCompletedMeta}
        zh={zh}
        disabled={locked}
        onAuthModeChange={(nextMode) => {
          setAuthMode(nextMode)
          if (nextMode !== 'credentials') setAuthCompletedMeta(undefined)
        }}
        onCompleted={handleAuthCompleted}
        onRestart={() => setAuthCompletedMeta(undefined)}
      />
      <InstanceForm
        value={value}
        provider={group.provider}
        credentials={credentials}
        disabled={locked}
        zh={zh}
        hideCredentials={authMode !== 'credentials' && authCompletedMeta === undefined}
        onChange={setValue}
        resolveCredentials={resolveCredentials}
      />
      <div className="channel-dialog-footer">
        <Button appearance="ghost" onClick={() => data.openSettings('security')}>
          {zh ? '管理凭据' : 'Manage credentials'}
        </Button>
        {pending && !busy && (
          <Button
            appearance="ghost"
            onClick={() => {
              clearPending()
              setFailed(false)
              setMessage('')
            }}
          >
            {zh ? '取消等待' : 'Cancel'}
          </Button>
        )}
        {pending && failed && !busy && (
          <Button
            appearance="ghost"
            onClick={() => {
              clearPending()
              setFailed(false)
              setRestarted(true)
              setMessage('')
              onRefresh()
            }}
          >
            {zh ? '重新开始' : 'Start over'}
          </Button>
        )}
        <Button
          appearance="primary"
          disabled={
            busy ||
            !!group.error ||
            !group.configurationRevision ||
            (needsWorkspaceContext && (!context || !value.workspace))
          }
          loading={busy}
          onClick={() => void save(false)}
        >
          {pending
            ? existing
              ? zh
                ? '继续保存'
                : 'Continue saving'
              : zh
                ? '继续创建'
                : 'Continue creating'
            : existing
              ? zh
                ? '保存修改'
                : 'Save changes'
              : zh
                ? '创建连接'
                : 'Create connection'}
        </Button>
      </div>
      {message && (
        <p role="status" className="channel-notice">
          {message}
        </p>
      )}
    </>
  )
}
