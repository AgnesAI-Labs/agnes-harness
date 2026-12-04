import {
  Banner,
  Button,
  Icon,
  MetaText,
  Segmented,
  Select,
  SettingsCheckbox,
  SettingsInput,
  Tag,
} from '@agnes/web-ui'
import { useEffect, useMemo, useState } from 'react'
import { ChannelStatus, channelConnectionState } from '../pages/channel-presentation.js'
import { openPlugins } from '../pages/plugins/route.js'
import { channelText } from './channel-locale.js'
import type { DraftChannelSelection } from './draft-channel-state.js'
import {
  type AttachmentMode,
  type AttachmentVerbosity,
  flattenBindings,
  instanceKey,
  type SessionChannelBinding,
  type SessionChannelCapabilities,
  type SessionChannelInstance,
} from './session-channel-types.js'

const TARGET_ID_PATTERN = /^[a-f0-9]{32}$/

function ModeControls({
  mode,
  verbosity,
  disabled,
  zh,
  testIdPrefix = 'channel',
  onMode,
  onVerbosity,
}: {
  mode: AttachmentMode
  verbosity: AttachmentVerbosity
  disabled: boolean
  zh: boolean
  testIdPrefix?: string
  onMode(next: AttachmentMode): void
  onVerbosity(next: AttachmentVerbosity): void
}) {
  const lang = zh ? 'zh-CN' : 'en'
  return (
    <div className="channel-popover-modes">
      <Segmented<AttachmentMode>
        label={channelText('channel.popover.modeLabel', undefined, lang)}
        value={mode}
        disabled={disabled}
        onChange={onMode}
        options={[
          {
            value: 'sync',
            label: channelText('channel.popover.mode.sync', undefined, lang),
            testId: `${testIdPrefix}-mode-sync`,
          },
          {
            value: 'notify-approve',
            label: channelText('channel.popover.mode.notify', undefined, lang),
            testId: `${testIdPrefix}-mode-notify-approve`,
          },
          {
            value: 'context-only',
            label: channelText('channel.popover.mode.context', undefined, lang),
            testId: `${testIdPrefix}-mode-context-only`,
          },
        ]}
      />
      {mode === 'sync' && (
        <Segmented<AttachmentVerbosity>
          label={channelText('channel.popover.verbosityLabel', undefined, lang)}
          value={verbosity}
          disabled={disabled}
          onChange={onVerbosity}
          options={[
            {
              value: 'concise',
              label: channelText('channel.popover.verbosity.concise', undefined, lang),
              testId: `${testIdPrefix}-verbosity-concise`,
            },
            {
              value: 'verbose',
              label: channelText('channel.popover.verbosity.verbose', undefined, lang),
              testId: `${testIdPrefix}-verbosity-verbose`,
            },
          ]}
        />
      )}
    </div>
  )
}

function ActiveBindingItem({
  binding,
  busy,
  zh,
  onUpdate,
  onUnbind,
}: {
  binding: SessionChannelBinding
  busy: boolean
  zh: boolean
  onUpdate(
    binding: SessionChannelBinding,
    patch: {
      mode?: AttachmentMode
      verbosity?: AttachmentVerbosity
      capabilities?: Partial<SessionChannelCapabilities>
    },
  ): void
  onUnbind(binding: SessionChannelBinding): void
}) {
  const lang = zh ? 'zh-CN' : 'en'
  const controlsDisabled = busy || binding.state !== 'active'
  return (
    <div className="channel-popover-binding" data-testid="channel-active-binding">
      <div className="channel-popover-binding-head">
        <div className="channel-popover-binding-title">
          <strong>{binding.label}</strong>
          <MetaText>
            {binding.providerName} · {binding.instanceLabel}
          </MetaText>
        </div>
        <div className="channel-popover-binding-actions">
          {binding.state !== 'active' && (
            <Tag tone="warn">
              {channelText(
                binding.state === 'waiting'
                  ? 'channel.capsule.status.waiting'
                  : 'channel.capsule.status.pending',
                undefined,
                lang,
              )}
            </Tag>
          )}
          <Button
            size="small"
            appearance="ghost"
            data-testid="channel-binding-unbind"
            disabled={busy}
            onClick={() => onUnbind(binding)}
          >
            {channelText('channel.popover.unbind', undefined, lang)}
          </Button>
        </div>
      </div>
      <ModeControls
        mode={binding.mode}
        verbosity={binding.verbosity}
        disabled={controlsDisabled}
        zh={zh}
        onMode={(mode) => {
          if (mode !== binding.mode) onUpdate(binding, { mode })
        }}
        onVerbosity={(verbosity) => {
          if (verbosity !== binding.verbosity) onUpdate(binding, { verbosity })
        }}
      />
      <div className="channel-popover-capabilities">
        <SettingsCheckbox
          data-testid="channel-capability-read-history"
          label={channelText('channel.popover.capability.readHistory', undefined, lang)}
          checked={binding.capabilities.readHistory}
          disabled={controlsDisabled || !binding.adapterSupportsRead}
          onChange={(event) => onUpdate(binding, { capabilities: { readHistory: event.target.checked } })}
        />
        {!binding.adapterSupportsRead && (
          <p className="channel-popover-hint" data-testid="channel-capability-read-unsupported">
            {channelText('channel.popover.capability.readHistoryUnsupported', undefined, lang)}
          </p>
        )}
        <SettingsCheckbox
          data-testid="channel-capability-post-message"
          label={channelText('channel.popover.capability.postMessage', undefined, lang)}
          checked={binding.capabilities.postMessage}
          disabled={controlsDisabled}
          onChange={(event) => onUpdate(binding, { capabilities: { postMessage: event.target.checked } })}
        />
      </div>
    </div>
  )
}

function DraftSelectionCard({
  selection,
  busy,
  zh,
  onUpdate,
  onClear,
  onCreateNow,
}: {
  selection: DraftChannelSelection
  busy: boolean
  zh: boolean
  onUpdate(patch: { mode?: AttachmentMode; verbosity?: AttachmentVerbosity }): void
  onClear(): void
  onCreateNow?: (() => void) | undefined
}) {
  const lang = zh ? 'zh-CN' : 'en'
  return (
    <div className="channel-popover-draft" data-testid="channel-draft-selection">
      <div className="channel-popover-binding-head">
        <div className="channel-popover-binding-title">
          <strong>{selection.targetLabel}</strong>
          <MetaText>{selection.instanceId}</MetaText>
        </div>
        <Button
          size="small"
          appearance="ghost"
          data-testid="channel-draft-clear"
          disabled={busy}
          onClick={onClear}
        >
          {channelText('channel.popover.clearDraft', undefined, lang)}
        </Button>
      </div>
      <ModeControls
        mode={selection.mode}
        verbosity={selection.verbosity}
        disabled={busy}
        zh={zh}
        onMode={(mode) => onUpdate({ mode })}
        onVerbosity={(verbosity) => onUpdate({ verbosity })}
      />
      <p className="channel-popover-hint">{channelText('channel.popover.draftHint', undefined, lang)}</p>
      {onCreateNow && (
        <Button
          appearance="primary"
          size="small"
          data-testid="channel-draft-create-now"
          loading={busy}
          disabled={busy}
          onClick={onCreateNow}
        >
          {channelText(busy ? 'channel.popover.creatingNow' : 'channel.popover.createNow', undefined, lang)}
        </Button>
      )}
    </div>
  )
}

export interface SessionChannelPopoverProps {
  mode: 'live' | 'draft'
  instances: readonly SessionChannelInstance[]
  draftSelection?: DraftChannelSelection | undefined
  hasBindError?: boolean | undefined
  bindOutcomeUnknown?: boolean | undefined
  loading: boolean
  busy: boolean
  error: string
  zh: boolean
  onRefresh(): void
  onAttach(input: {
    instance: SessionChannelInstance
    targetId: string
    targetLabel: string
    mode: AttachmentMode
    verbosity: AttachmentVerbosity
  }): void
  onUpdateBinding(
    binding: SessionChannelBinding,
    patch: {
      mode?: AttachmentMode
      verbosity?: AttachmentVerbosity
      capabilities?: Partial<SessionChannelCapabilities>
    },
  ): void
  onUnbind(binding: SessionChannelBinding): void
  onSelectDraft(selection: DraftChannelSelection): void
  onUpdateDraft(patch: {
    mode?: AttachmentMode
    verbosity?: AttachmentVerbosity
    expectedVersion?: number
  }): void
  onClearDraft(): void
  onCreateNow?: (() => void) | undefined
  weChatExtension?: string | undefined
  onClose(): void
}

export function SessionChannelPopoverContent({
  mode,
  instances,
  draftSelection,
  hasBindError = false,
  bindOutcomeUnknown = false,
  loading,
  busy,
  error,
  zh,
  onRefresh,
  onAttach,
  onUpdateBinding,
  onUnbind,
  onSelectDraft,
  onUpdateDraft,
  onClearDraft,
  onCreateNow,
  weChatExtension,
  onClose,
}: SessionChannelPopoverProps) {
  const lang = zh ? 'zh-CN' : 'en'
  const activeBindings = useMemo(() => flattenBindings(instances), [instances])
  const attachableInstances = useMemo(
    () => instances.filter((item) => item.extension !== weChatExtension),
    [instances, weChatExtension],
  )
  const [selectedKey, setSelectedKey] = useState<string>('')
  const [pickedTarget, setPickedTarget] = useState<string>('')
  const [manualTarget, setManualTarget] = useState<string>('')
  const [attachMode, setAttachMode] = useState<AttachmentMode>('sync')
  const [attachVerbosity, setAttachVerbosity] = useState<AttachmentVerbosity>('concise')

  useEffect(() => {
    if (!attachableInstances.length) {
      setSelectedKey('')
      return
    }
    const stillValid = attachableInstances.some(
      (item) => instanceKey(item.extension, item.id) === selectedKey,
    )
    if (!stillValid) {
      const preferred =
        attachableInstances.find(
          (item) => !item.recovery && channelConnectionState(item.connection) === 'connected',
        ) ?? attachableInstances[0]!
      setSelectedKey(instanceKey(preferred.extension, preferred.id))
      setPickedTarget('')
      setManualTarget('')
    }
  }, [attachableInstances, selectedKey])

  useEffect(() => {
    if (!draftSelection || hasBindError || busy) return
    const matched = instances.find(
      (item) => item.extension === draftSelection.extension && item.id === draftSelection.instanceId,
    )
    if (matched && matched.version !== draftSelection.expectedVersion) {
      onUpdateDraft({ expectedVersion: matched.version })
    }
  }, [instances, draftSelection, hasBindError, busy, onUpdateDraft])

  const selectedInstance =
    attachableInstances.find((item) => instanceKey(item.extension, item.id) === selectedKey) ??
    attachableInstances[0]
  const attachableTargets = selectedInstance?.targets ?? []
  const manualTrimmed = manualTarget.trim()
  const chosenTarget = attachableTargets.find((target) => target.id === pickedTarget)
  const canAttachLive =
    !!selectedInstance &&
    !busy &&
    !bindOutcomeUnknown &&
    (chosenTarget
      ? chosenTarget.confirmed && !chosenTarget.unavailable
      : attachableTargets.length === 0 && TARGET_ID_PATTERN.test(manualTrimmed))

  const pickDraftTarget = (targetId: string, targetLabel: string) => {
    if (!selectedInstance) return
    onSelectDraft({
      extension: selectedInstance.extension,
      instanceId: selectedInstance.id,
      targetId,
      targetLabel,
      mode: draftSelection?.mode ?? attachMode,
      verbosity: draftSelection?.verbosity ?? attachVerbosity,
      expectedVersion: selectedInstance.version,
    })
  }

  return (
    <div className="channel-popover" data-testid="session-channel-popover">
      <div className="channel-popover-header">
        <strong>
          {channelText(
            mode === 'draft' ? 'channel.popover.draftTitle' : 'channel.popover.title',
            undefined,
            lang,
          )}
        </strong>
        <Button
          size="small"
          appearance="ghost"
          data-testid="channel-popover-refresh"
          disabled={loading || busy}
          onClick={onRefresh}
        >
          <Icon name="refresh-cw" size={16} />
          {channelText('channel.popover.refresh', undefined, lang)}
        </Button>
      </div>

      {error && (
        <Banner tone="error" data-testid="channel-popover-error">
          {error}
        </Banner>
      )}

      {weChatExtension && (
        <Button
          appearance="primary"
          size="small"
          disabled={busy || bindOutcomeUnknown}
          onClick={() => {
            onClose()
            openPlugins('channels')
          }}
        >
          {channelText('channel.wechat.manage', undefined, lang)}
        </Button>
      )}

      {mode === 'live' && activeBindings.length > 0 && (
        <section className="channel-popover-section">
          <MetaText>{channelText('channel.popover.activeSection', undefined, lang)}</MetaText>
          {activeBindings.map((binding) => (
            <ActiveBindingItem
              key={`${binding.extension}:${binding.instanceId}:${binding.targetId}`}
              binding={binding}
              busy={busy}
              zh={zh}
              onUpdate={onUpdateBinding}
              onUnbind={onUnbind}
            />
          ))}
        </section>
      )}

      {draftSelection && activeBindings.length === 0 && (
        <DraftSelectionCard
          selection={draftSelection}
          busy={busy}
          zh={zh}
          onUpdate={onUpdateDraft}
          onClear={onClearDraft}
          onCreateNow={mode === 'draft' ? onCreateNow : undefined}
        />
      )}

      {loading && attachableInstances.length === 0 ? (
        <p className="channel-popover-empty" role="status">
          {channelText('channel.popover.loading', undefined, lang)}
        </p>
      ) : attachableInstances.length === 0 ? (
        !weChatExtension && (
          <p className="channel-popover-empty">
            {channelText('channel.popover.noConnections', undefined, lang)}
          </p>
        )
      ) : (
        <section className="channel-popover-section">
          <MetaText>{channelText('channel.popover.attachSection', undefined, lang)}</MetaText>
          {attachableInstances.length > 1 ? (
            <Select
              aria-label={channelText('channel.popover.connectionLabel', undefined, lang)}
              placeholder={channelText('channel.popover.connectionPlaceholder', undefined, lang)}
              value={selectedInstance ? instanceKey(selectedInstance.extension, selectedInstance.id) : null}
              disabled={busy}
              options={attachableInstances.map((item) => ({
                value: instanceKey(item.extension, item.id),
                label: `${item.providerName} · ${item.label}`,
              }))}
              onChange={(next: string) => {
                setSelectedKey(next)
                setPickedTarget('')
                setManualTarget('')
              }}
            />
          ) : (
            selectedInstance && (
              <div className="channel-popover-instance-row">
                <span>
                  {selectedInstance.providerName} · {selectedInstance.label}
                </span>
                <ChannelStatus state={channelConnectionState(selectedInstance.connection)} zh={zh} />
              </div>
            )
          )}

          {attachableTargets.length > 0 ? (
            <div className="channel-popover-targets" data-testid="channel-target-list">
              {attachableTargets.map((target) => {
                const disabled = busy || !target.confirmed || target.unavailable
                const selected =
                  mode === 'draft'
                    ? draftSelection?.targetId === target.id &&
                      draftSelection?.instanceId === selectedInstance?.id
                    : pickedTarget === target.id
                return (
                  <Button
                    key={target.id}
                    size="small"
                    appearance={selected ? 'primary' : 'ghost'}
                    className="channel-popover-target-btn"
                    data-testid={
                      mode === 'draft'
                        ? `channel-draft-target-${target.id}`
                        : `channel-live-target-${target.id}`
                    }
                    disabled={disabled}
                    onClick={() => {
                      if (mode === 'draft') pickDraftTarget(target.id, target.label)
                      else setPickedTarget(target.id)
                    }}
                  >
                    <span className="channel-popover-target-name">{target.label}</span>
                    {!target.confirmed && (
                      <MetaText>{channelText('channel.popover.targetWaiting', undefined, lang)}</MetaText>
                    )}
                    {target.unavailable && (
                      <MetaText>{channelText('channel.popover.targetTaken', undefined, lang)}</MetaText>
                    )}
                  </Button>
                )
              })}
            </div>
          ) : (
            <div className="channel-popover-manual">
              <p className="channel-popover-hint">
                {channelText('channel.popover.manualTargetHint', undefined, lang)}
              </p>
              <SettingsInput
                aria-label={channelText('channel.popover.manualTargetLabel', undefined, lang)}
                placeholder={channelText('channel.popover.manualTargetPlaceholder', undefined, lang)}
                data-testid="channel-manual-target-input"
                value={manualTarget}
                disabled={busy}
                onChange={(event) => setManualTarget(event.target.value)}
              />
              {mode === 'draft' && (
                <Button
                  size="small"
                  disabled={busy || !TARGET_ID_PATTERN.test(manualTrimmed)}
                  data-testid="channel-draft-manual-select"
                  onClick={() => pickDraftTarget(manualTrimmed, manualTrimmed.slice(0, 8))}
                >
                  {channelText('channel.popover.attach', undefined, lang)}
                </Button>
              )}
            </div>
          )}

          {mode === 'live' && (
            <>
              <ModeControls
                mode={attachMode}
                verbosity={attachVerbosity}
                disabled={busy}
                zh={zh}
                testIdPrefix="channel-attach"
                onMode={setAttachMode}
                onVerbosity={setAttachVerbosity}
              />
              <Button
                appearance="primary"
                size="small"
                data-testid="channel-live-attach"
                loading={busy}
                disabled={!canAttachLive}
                onClick={() => {
                  if (!selectedInstance) return
                  const targetId = chosenTarget?.id ?? manualTrimmed
                  const targetLabel = chosenTarget?.label ?? manualTrimmed
                  onAttach({
                    instance: selectedInstance,
                    targetId,
                    targetLabel,
                    mode: attachMode,
                    verbosity: attachVerbosity,
                  })
                }}
              >
                {channelText('channel.popover.attach', undefined, lang)}
              </Button>
            </>
          )}
        </section>
      )}

      <div className="channel-popover-footer">
        <Button
          size="small"
          appearance="ghost"
          onClick={() => {
            onClose()
            openPlugins('channels')
          }}
        >
          {channelText('channel.popover.manage', undefined, lang)}
        </Button>
      </div>
    </div>
  )
}
