import type {
  ChannelAuthAccountMeta,
  ChannelAuthStartParams,
  ChannelAuthStepResult,
  JsonValue,
  ProfileServiceReceipt,
} from '@agnes/protocol'
import {
  Banner,
  Button,
  CopyButton,
  Field,
  MetaText,
  QrCodeSvg,
  SettingsChoice,
  SettingsGroup,
  SettingsInput,
  Tag,
} from '@agnes/web-ui'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { channelText } from '../channels/channel-locale.js'
import type { Provider } from './channel-types.js'

export type ChannelAuthMode = 'credentials' | 'qr' | 'device-code'
export type ChannelAuthBound = Extract<ChannelAuthStepResult, { state: 'bound' }>
export type ChannelAuthCompletedPayload = {
  credentialRefs: Record<string, string>
  accountMeta?: ChannelAuthAccountMeta | undefined
}

const POLL_DELAY_MS = 250

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function safeHttpsVerificationUrl(raw: string | undefined): string | undefined {
  if (!raw || raw !== raw.trim() || hasControlOrSpace(raw) || !raw.startsWith('https://')) {
    return undefined
  }
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : undefined
  } catch {
    return undefined
  }
}

function secondsUntil(expiresAt: string | undefined, nowMs: number): number | undefined {
  if (!expiresAt) return undefined
  const target = Date.parse(expiresAt)
  if (!Number.isFinite(target)) return undefined
  return Math.max(0, Math.ceil((target - nowMs) / 1000))
}

function isTerminalState(state: ChannelAuthStepResult['state'] | undefined): boolean {
  return state === 'completed' || state === 'expired' || state === 'failed' || state === 'bound'
}

function shouldPollState(state: ChannelAuthStepResult['state']): boolean {
  return state === 'qr' || state === 'device-code' || state === 'scanned' || state === 'approval-required'
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return direct
  const nested = (error as { data?: { code?: unknown } }).data?.code
  return typeof nested === 'string' ? nested : undefined
}

function sessionBindingError(code: string | undefined, newSession: boolean): string | undefined {
  switch (code) {
    case 'binding-conflict':
      return newSession ? 'channel.wechat.conflict' : 'channel.sessionQr.conflict'
    case 'binding-unavailable':
      return newSession ? 'channel.wechat.unavailable' : 'channel.sessionQr.unavailable'
    case 'approval-refused':
      return 'channel.sessionQr.refused'
    default:
      return undefined
  }
}

export function interactiveAuthModes(provider: Provider): ChannelAuthMode[] {
  const modes = provider.manifest.auth?.modes
  if (!modes?.length) return []
  return modes.some((mode) => mode === 'qr' || mode === 'device-code') ? [...modes] : []
}

export function defaultAuthMode(provider: Provider, hasExisting: boolean): ChannelAuthMode {
  const modes = interactiveAuthModes(provider)
  if (!modes.length) return 'credentials'
  if (hasExisting && modes.includes('credentials')) return 'credentials'
  return provider.manifest.auth?.default ?? modes[0] ?? 'credentials'
}

function ChannelAuthStepView({
  step,
  loading,
  cancelled,
  errorText,
  remaining,
  disabled,
  bind,
  submitting,
  codeInputId,
  codeValue,
  codeError,
  t,
  onCodeChange,
  onSubmitCode,
  onCancel,
  onRetry,
}: {
  step?: ChannelAuthStepResult | undefined
  loading: boolean
  cancelled: boolean
  errorText: string
  remaining?: number | undefined
  disabled?: boolean | undefined
  bind: ChannelAuthStartParams['bind']
  submitting: boolean
  codeInputId: string
  codeValue: string
  codeError: string
  t: (key: string, vars?: Readonly<Record<string, string | number>>) => string
  onCodeChange(value: string): void
  onSubmitCode(): void
  onCancel(): void
  onRetry(): void
}) {
  const sessionBinding = Boolean(bind)
  const newSession = bind !== undefined && 'kind' in bind
  const reauthorize = bind && 'instanceId' in bind && bind.instanceId
  const isDisabled = Boolean(disabled)
  const verificationUrl =
    step?.state === 'device-code' ? safeHttpsVerificationUrl(step.verificationUrl) : undefined
  const sessionError =
    sessionBinding && step?.state === 'failed' ? sessionBindingError(step.code, newSession) : undefined
  return (
    <div className="channel-auth-flow" data-testid="channel-auth-flow">
      {loading && <MetaText>{t('channel.auth.starting')}</MetaText>}
      {step?.state === 'approval-required' && (
        <div className="channel-auth-status">
          <Banner tone="info">
            {t(
              newSession
                ? 'channel.wechat.approval'
                : reauthorize
                  ? 'channel.wechat.reauthApproval'
                  : 'channel.sessionQr.approval',
            )}
          </Banner>
          <div className="channel-auth-actions">
            <Button appearance="ghost" disabled={isDisabled} onClick={onCancel}>
              {t('channel.auth.cancel')}
            </Button>
          </div>
        </div>
      )}
      {step?.state === 'qr' && (
        <div className="channel-auth-qr-card" data-testid="channel-auth-qr">
          <QrCodeSvg
            payload={step.qrPayload}
            size={200}
            label={t('channel.auth.qrLabel')}
            invalidLabel={t('channel.auth.qrInvalid')}
          />
          <div className="channel-auth-meta">
            <Tag tone="info">{t('channel.auth.waitingScan')}</Tag>
            {remaining !== undefined && (
              <MetaText>{t('channel.auth.expiresIn', { seconds: remaining })}</MetaText>
            )}
          </div>
          <MetaText>
            {step.hint || t(sessionBinding ? 'channel.sessionQr.scan' : 'channel.auth.qrHint')}
          </MetaText>
          <div className="channel-auth-actions">
            <Button appearance="ghost" disabled={isDisabled} onClick={onCancel}>
              {t('channel.auth.cancel')}
            </Button>
          </div>
        </div>
      )}
      {step?.state === 'device-code' && (
        <div className="channel-auth-device-card" data-testid="channel-auth-device-code">
          <div className="channel-auth-code-row">
            <div className="channel-auth-code-box">
              <MetaText>{t('channel.auth.deviceCodeLabel')}</MetaText>
              <code className="channel-auth-user-code">{step.userCode}</code>
            </div>
            <CopyButton
              text={step.userCode}
              label={t('channel.auth.deviceCodeCopy')}
              copiedLabel={t('channel.auth.deviceCodeCopied')}
            />
          </div>
          {verificationUrl && (
            <a
              className="channel-auth-link"
              href={verificationUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="channel-auth-verification-link"
            >
              {t('channel.auth.deviceCodeOpen')}
            </a>
          )}
          <div className="channel-auth-meta">
            <Tag tone="info">{t('channel.auth.deviceCodeWaiting')}</Tag>
            {remaining !== undefined && (
              <MetaText>{t('channel.auth.expiresIn', { seconds: remaining })}</MetaText>
            )}
          </div>
          {step.hint && <MetaText>{step.hint}</MetaText>}
          <div className="channel-auth-actions">
            <Button appearance="ghost" disabled={isDisabled} onClick={onCancel}>
              {t('channel.auth.cancel')}
            </Button>
          </div>
        </div>
      )}
      {step?.state === 'scanned' && (
        <div className="channel-auth-status" data-testid="channel-auth-scanned">
          <Banner tone="info">{step.hint || t('channel.auth.scanned')}</Banner>
          <div className="channel-auth-actions">
            <Button appearance="ghost" disabled={isDisabled} onClick={onCancel}>
              {t('channel.auth.cancel')}
            </Button>
          </div>
        </div>
      )}
      {step?.state === 'verify-code' && (
        <div className="channel-auth-verify" data-testid="channel-auth-verify">
          <Field label={step.prompt || t('channel.auth.verifyPrompt')} htmlFor={codeInputId}>
            <SettingsInput
              id={codeInputId}
              data-testid="channel-auth-code-input"
              maxLength={step.maxLength ?? 12}
              disabled={isDisabled || submitting}
              placeholder={t('channel.auth.verifyPlaceholder')}
              value={codeValue}
              onChange={(event) => onCodeChange(event.target.value)}
            />
          </Field>
          {codeError && <Banner tone="error">{codeError}</Banner>}
          <div className="channel-auth-actions">
            <Button appearance="ghost" disabled={isDisabled || submitting} onClick={onCancel}>
              {t('channel.auth.cancel')}
            </Button>
            <Button
              appearance="primary"
              disabled={isDisabled || submitting || !codeValue.trim()}
              loading={submitting}
              onClick={onSubmitCode}
            >
              {t('channel.auth.verifySubmit')}
            </Button>
          </div>
        </div>
      )}
      {step?.state === 'completed' && (
        <div className="channel-auth-completed" data-testid="channel-auth-completed">
          <Banner tone="info">
            {step.accountMeta?.displayName
              ? t('channel.auth.completedAccount', { name: step.accountMeta.displayName })
              : t('channel.auth.completed')}
          </Banner>
        </div>
      )}
      {step?.state === 'bound' && (
        <div className="channel-auth-completed" data-testid="channel-session-qr-bound">
          <Banner tone="info">
            {t(
              newSession
                ? 'channel.wechat.firstMessage'
                : reauthorize
                  ? 'channel.wechat.reauthorized'
                  : 'channel.sessionQr.bound',
            )}
          </Banner>
        </div>
      )}
      {cancelled && (
        <div className="channel-auth-cancelled" data-testid="channel-auth-cancelled">
          <Banner tone="info">{t('channel.auth.cancelled')}</Banner>
          <div className="channel-auth-actions">
            <Button
              appearance="secondary"
              data-testid="channel-auth-retry"
              disabled={isDisabled}
              onClick={onRetry}
            >
              {t('channel.auth.retry')}
            </Button>
          </div>
        </div>
      )}
      {(step?.state === 'expired' || step?.state === 'failed' || errorText) && (
        <div className="channel-auth-error" data-testid="channel-auth-error">
          <Banner tone={step?.state === 'expired' ? 'warning' : 'error'}>
            {errorText ||
              (sessionError && t(sessionError)) ||
              (step?.state === 'expired'
                ? step.message || t('channel.auth.expired')
                : step?.state === 'failed'
                  ? step.message || t('channel.auth.failed')
                  : t('channel.auth.failed'))}
          </Banner>
          <div className="channel-auth-actions">
            <Button appearance="secondary" disabled={isDisabled} onClick={onRetry}>
              {t('channel.auth.retry')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

export function ChannelAuthFlow({
  call,
  extension,
  mode,
  config,
  zh,
  disabled,
  bind,
  onApprovalRequired,
  onBound,
  onCompleted,
  onCancel,
  onRetry,
}: {
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  extension: string
  mode: 'qr' | 'device-code'
  config?: JsonValue | undefined
  zh: boolean
  disabled?: boolean | undefined
  bind?: ChannelAuthStartParams['bind']
  onApprovalRequired?: ((receipt: ProfileServiceReceipt) => void) | undefined
  onBound?: ((result: ChannelAuthBound) => void) | undefined
  onCompleted?: ((result: ChannelAuthCompletedPayload) => void) | undefined
  onCancel?(): void
  onRetry?(): void
}) {
  const lang = zh ? 'zh-CN' : 'en'
  const t = useCallback(
    (key: string, vars?: Readonly<Record<string, string | number>>) => channelText(key, vars, lang),
    [lang],
  )
  const tRef = useRef(t)
  tRef.current = t
  const newSession = bind !== undefined && 'kind' in bind
  const codeInputId = useId()
  const [step, setStep] = useState<ChannelAuthStepResult>()
  const [loading, setLoading] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [codeValue, setCodeValue] = useState('')
  const [codeError, setCodeError] = useState('')
  const [errorText, setErrorText] = useState('')
  const [runNonce, setRunNonce] = useState(0)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const aliveRef = useRef(false)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout>>()
  const attemptIdRef = useRef<string>()
  const terminalRef = useRef(false)
  const completedAttemptRef = useRef<string>()
  const approvalIdRef = useRef<string>()
  const runIdRef = useRef(0)
  const submittingRef = useRef(false)
  const onCompletedRef = useRef(onCompleted)
  onCompletedRef.current = onCompleted
  const onApprovalRequiredRef = useRef(onApprovalRequired)
  onApprovalRequiredRef.current = onApprovalRequired
  const onBoundRef = useRef(onBound)
  onBoundRef.current = onBound
  const configRef = useRef(config)
  configRef.current = config

  const clearPoll = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = undefined
    }
  }, [])

  const cancelAttempt = useCallback(
    (id: string | undefined) => {
      if (!id) return
      void call('channels.auth.cancel', {
        attemptId: id,
        ...(bind ? { bind } : {}),
      }).catch(() => undefined)
    },
    [bind, call],
  )

  const applyStep = useCallback(
    (next: ChannelAuthStepResult) => {
      attemptIdRef.current = next.attemptId
      terminalRef.current = isTerminalState(next.state)
      if (newSession && (next.state === 'completed' || (next.state === 'bound' && !next.sessionId))) {
        setStep(undefined)
        setErrorText(tRef.current('channel.wechat.unconfirmed'))
        return
      }
      setStep(next)
      setCancelled(false)
      setErrorText('')
      if (next.state === 'approval-required' && next.receipt.state === 'approval-required') {
        const approvalId = next.receipt.decision?.id
        if (approvalId && approvalId !== approvalIdRef.current) {
          approvalIdRef.current = approvalId
          onApprovalRequiredRef.current?.(next.receipt)
        }
      }
      if (next.state === 'bound') onBoundRef.current?.(next)
      if (next.state === 'completed' && completedAttemptRef.current !== next.attemptId) {
        completedAttemptRef.current = next.attemptId
        onCompletedRef.current?.({
          credentialRefs: next.credentialRefs,
          ...(next.accountMeta ? { accountMeta: next.accountMeta } : {}),
        })
      }
    },
    [newSession],
  )

  const schedulePoll = useCallback(
    (attemptId: string, runId: number) => {
      clearPoll()
      pollTimerRef.current = setTimeout(() => {
        if (
          runIdRef.current !== runId ||
          !aliveRef.current ||
          terminalRef.current ||
          attemptIdRef.current !== attemptId
        ) {
          return
        }
        void call<ChannelAuthStepResult>('channels.auth.poll', {
          attemptId,
          ...(bind ? { bind } : {}),
        })
          .then((next) => {
            if (
              runIdRef.current !== runId ||
              !aliveRef.current ||
              terminalRef.current ||
              attemptIdRef.current !== attemptId
            ) {
              return
            }
            applyStep(next)
            if (shouldPollState(next.state)) schedulePoll(next.attemptId, runId)
          })
          .catch(() => {
            if (
              runIdRef.current !== runId ||
              !aliveRef.current ||
              terminalRef.current ||
              attemptIdRef.current !== attemptId
            ) {
              return
            }
            const failedId = attemptIdRef.current
            attemptIdRef.current = undefined
            terminalRef.current = true
            if (!newSession) cancelAttempt(failedId)
            setStep(undefined)
            setErrorText(tRef.current(newSession ? 'channel.wechat.unconfirmed' : 'channel.auth.failed'))
          })
      }, POLL_DELAY_MS)
    },
    [applyStep, bind, call, cancelAttempt, clearPoll, newSession],
  )

  useEffect(() => {
    if (disabled || runNonce < 0) {
      setStep(undefined)
      setLoading(false)
      return
    }
    const runId = ++runIdRef.current
    aliveRef.current = true
    terminalRef.current = false
    attemptIdRef.current = undefined
    submittingRef.current = false
    clearPoll()
    setStep(undefined)
    setCancelled(false)
    setSubmitting(false)
    setCodeValue('')
    setCodeError('')
    setErrorText('')
    setLoading(true)

    void call<ChannelAuthStepResult>('channels.auth.start', {
      extension,
      mode,
      ...(configRef.current !== undefined ? { config: configRef.current } : {}),
      ...(bind ? { bind } : {}),
    })
      .then((initial) => {
        if (runIdRef.current !== runId || !aliveRef.current || terminalRef.current) {
          if (!newSession && !isTerminalState(initial.state)) cancelAttempt(initial.attemptId)
          return
        }
        setLoading(false)
        applyStep(initial)
        if (shouldPollState(initial.state)) schedulePoll(initial.attemptId, runId)
      })
      .catch(() => {
        if (runIdRef.current !== runId || !aliveRef.current || terminalRef.current) return
        setLoading(false)
        terminalRef.current = true
        setErrorText(tRef.current(newSession ? 'channel.wechat.unconfirmed' : 'channel.auth.failed'))
      })

    return () => {
      runIdRef.current++
      aliveRef.current = false
      submittingRef.current = false
      clearPoll()
      const currentId = attemptIdRef.current
      attemptIdRef.current = undefined
      if (currentId && !terminalRef.current && !newSession) {
        terminalRef.current = true
        cancelAttempt(currentId)
      }
    }
  }, [
    applyStep,
    bind,
    call,
    cancelAttempt,
    clearPoll,
    disabled,
    extension,
    mode,
    newSession,
    runNonce,
    schedulePoll,
  ])

  const expiresAt =
    step && (step.state === 'qr' || step.state === 'device-code' || step.state === 'verify-code')
      ? step.expiresAt
      : undefined

  useEffect(() => {
    if (!expiresAt) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [expiresAt])

  const submitVerifyCode = async () => {
    if (submittingRef.current || !step || step.state !== 'verify-code') return
    const trimmed = codeValue.trim()
    const min = step.minLength ?? 4
    const max = step.maxLength ?? 12
    if (trimmed.length < min || trimmed.length > max) {
      setCodeError(t('channel.auth.verifyInvalid', { min, max }))
      return
    }
    const runId = runIdRef.current
    const attemptId = step.attemptId
    submittingRef.current = true
    setCodeError('')
    setSubmitting(true)
    try {
      const next = await call<ChannelAuthStepResult>('channels.auth.submitCode', {
        attemptId,
        code: trimmed,
        ...(bind ? { bind } : {}),
      })
      if (
        runIdRef.current !== runId ||
        !aliveRef.current ||
        terminalRef.current ||
        attemptIdRef.current !== attemptId
      ) {
        return
      }
      applyStep(next)
      setCodeValue('')
      if (shouldPollState(next.state)) schedulePoll(next.attemptId, runId)
    } catch (error) {
      if (
        runIdRef.current !== runId ||
        !aliveRef.current ||
        terminalRef.current ||
        attemptIdRef.current !== attemptId
      ) {
        return
      }
      if (errorCode(error) === 'INVALID_REQUEST') {
        setCodeError(t('channel.auth.failed'))
        return
      }
      const failedId = attemptIdRef.current
      attemptIdRef.current = undefined
      terminalRef.current = true
      clearPoll()
      if (!newSession) cancelAttempt(failedId)
      setStep(undefined)
      setCodeError('')
      setErrorText(t(newSession ? 'channel.wechat.unconfirmed' : 'channel.auth.failed'))
    } finally {
      if (runIdRef.current === runId) {
        submittingRef.current = false
        if (aliveRef.current) setSubmitting(false)
      }
    }
  }

  const showCancelled = (acknowledged = false) => {
    runIdRef.current++
    clearPoll()
    submittingRef.current = false
    setSubmitting(false)
    setLoading(false)
    const id = attemptIdRef.current
    attemptIdRef.current = undefined
    if (!acknowledged && id && !terminalRef.current) {
      terminalRef.current = true
      cancelAttempt(id)
    } else {
      terminalRef.current = true
    }
    setStep(undefined)
    setErrorText('')
    setCodeError('')
    setCancelled(true)
    onCancel?.()
  }

  const handleCancel = () => {
    const attemptId = attemptIdRef.current
    if (!bind || !attemptId || terminalRef.current) {
      showCancelled()
      return
    }
    const runId = runIdRef.current
    void call<{ cancelled: boolean }>('channels.auth.cancel', {
      attemptId,
      bind,
    })
      .then(({ cancelled }) => {
        if (cancelled && aliveRef.current && runIdRef.current === runId) showCancelled(true)
      })
      .catch(() => undefined)
  }

  const handleRetry = () => {
    runIdRef.current++
    completedAttemptRef.current = undefined
    setCancelled(false)
    onRetry?.()
    setRunNonce((n) => n + 1)
  }

  return (
    <ChannelAuthStepView
      step={step}
      loading={loading}
      cancelled={cancelled}
      errorText={errorText}
      remaining={secondsUntil(expiresAt, nowMs)}
      disabled={disabled}
      bind={bind}
      submitting={submitting}
      codeInputId={codeInputId}
      codeValue={codeValue}
      codeError={codeError}
      t={t}
      onCodeChange={(next) => {
        setCodeValue(next)
        if (codeError) setCodeError('')
      }}
      onSubmitCode={() => void submitVerifyCode()}
      onCancel={handleCancel}
      onRetry={handleRetry}
    />
  )
}

export function ChannelAuthSection({
  call,
  provider,
  config,
  authMode,
  completedMeta,
  zh,
  disabled,
  onAuthModeChange,
  onCompleted,
  onRestart,
}: {
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  provider: Provider
  config?: JsonValue | undefined
  authMode: ChannelAuthMode
  completedMeta?: ChannelAuthAccountMeta | null | undefined
  zh: boolean
  disabled?: boolean | undefined
  onAuthModeChange(mode: ChannelAuthMode): void
  onCompleted(result: ChannelAuthCompletedPayload): void
  onRestart(): void
}) {
  const radioName = useId()
  const modes = interactiveAuthModes(provider)
  if (!modes.length) return null
  const lang = zh ? 'zh-CN' : 'en'
  const t = (key: string, vars?: Readonly<Record<string, string | number>>) => channelText(key, vars, lang)
  const isDisabled = Boolean(disabled)
  const fallbackMode: ChannelAuthMode = modes.includes('credentials')
    ? 'credentials'
    : (modes[0] ?? 'credentials')

  return (
    <div className="channel-auth-section" data-testid="channel-auth-section">
      <Field label={t('channel.auth.modeLabel')}>
        <SettingsGroup
          role="radiogroup"
          aria-label={t('channel.auth.modeLabel')}
          className="channel-auth-modes"
        >
          {modes.map((m) => (
            <SettingsChoice
              key={m}
              type="radio"
              name={radioName}
              value={m}
              label={t(`channel.auth.mode.${m}`)}
              checked={authMode === m}
              disabled={isDisabled}
              data-testid={`channel-auth-mode-${m}`}
              onChange={() => onAuthModeChange(m)}
            />
          ))}
        </SettingsGroup>
      </Field>
      {authMode !== 'credentials' &&
        (completedMeta !== undefined ? (
          <div className="channel-auth-completed" data-testid="channel-auth-completed">
            <Banner
              tone="info"
              action={
                <Button appearance="ghost" disabled={isDisabled} onClick={onRestart}>
                  {t('channel.auth.reauthenticate')}
                </Button>
              }
            >
              {completedMeta?.displayName
                ? t('channel.auth.completedAccount', { name: completedMeta.displayName })
                : t('channel.auth.completed')}
            </Banner>
          </div>
        ) : (
          <ChannelAuthFlow
            call={call}
            extension={provider.extension}
            mode={authMode}
            config={config}
            zh={zh}
            disabled={disabled}
            onCompleted={onCompleted}
            onCancel={() => {
              if (fallbackMode !== authMode) onAuthModeChange(fallbackMode)
            }}
          />
        ))}
    </div>
  )
}
