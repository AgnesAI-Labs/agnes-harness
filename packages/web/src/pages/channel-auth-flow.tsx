import type { ChannelAuthStepResult, ProfileServiceReceipt } from '@agnes/protocol'
import { Banner, Button, Field, MetaText, QrCodeSvg, SettingsInput, Tag } from '@agnes/web-ui'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { channelText } from '../channels/channel-locale.js'
import type { BotReauthorization } from './channel-dialog-state.js'

type BotAuthBinding = { kind: 'new-session'; operationId: string } | BotReauthorization

const POLL_DELAY_MS = 250
const FEISHU_BOT_APPLINK =
  /(?:^|[（(\s])(https:\/\/applink\.(?:feishu\.cn|larksuite\.com)\/client\/bot\/open\?appId=cli_[A-Za-z0-9_-]{1,240})(?=$|[）)\s])/u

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
  return state === 'qr' || state === 'scanned' || state === 'approval-required'
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return direct
  const nested = (error as { data?: { code?: unknown } }).data?.code
  return typeof nested === 'string' ? nested : undefined
}

function bindingError(code: string | undefined): string | undefined {
  switch (code) {
    case 'binding-conflict':
      return 'channel.bot.conflict'
    case 'binding-unavailable':
      return 'channel.bot.unavailableAuth'
    case 'approval-refused':
      return 'channel.bot.refused'
    default:
      return undefined
  }
}

function feishuBotHint(hint: string) {
  const match = FEISHU_BOT_APPLINK.exec(hint)
  const href = match?.[1]
  if (!match || !href) return hint
  const start = match.index + match[0].length - href.length
  return (
    <>
      {hint.slice(0, start)}
      <a href={href} target="_blank" rel="noopener noreferrer">
        {href}
      </a>
      {hint.slice(start + href.length)}
    </>
  )
}

function ChannelAuthStepView({
  step,
  feishu,
  loading,
  cancelled,
  errorText,
  remaining,
  newSession,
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
  feishu: boolean
  loading: boolean
  cancelled: boolean
  errorText: string
  remaining?: number | undefined
  newSession: boolean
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
  const sessionError = step?.state === 'failed' ? bindingError(step.code) : undefined
  return (
    <div className="channel-auth-flow" data-testid="channel-auth-flow">
      {loading && <MetaText>{t('channel.auth.starting')}</MetaText>}
      {step?.state === 'approval-required' && (
        <div className="channel-auth-status">
          <Banner tone="info">{t(newSession ? 'channel.bot.approval' : 'channel.bot.reauthApproval')}</Banner>
          <div className="channel-auth-actions">
            <Button appearance="ghost" onClick={onCancel}>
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
          <MetaText>{step.hint || t('channel.auth.qrHint')}</MetaText>
          <div className="channel-auth-actions">
            <Button appearance="ghost" onClick={onCancel}>
              {t('channel.auth.cancel')}
            </Button>
          </div>
        </div>
      )}
      {step?.state === 'scanned' && (
        <div className="channel-auth-status" data-testid="channel-auth-scanned">
          <Banner tone="info">
            {step.hint ? (feishu ? feishuBotHint(step.hint) : step.hint) : t('channel.auth.scanned')}
          </Banner>
          <div className="channel-auth-actions">
            <Button appearance="ghost" onClick={onCancel}>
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
              disabled={submitting}
              placeholder={t('channel.auth.verifyPlaceholder')}
              value={codeValue}
              onChange={(event) => onCodeChange(event.target.value)}
            />
          </Field>
          {codeError && <Banner tone="error">{codeError}</Banner>}
          <div className="channel-auth-actions">
            <Button appearance="ghost" disabled={submitting} onClick={onCancel}>
              {t('channel.auth.cancel')}
            </Button>
            <Button
              appearance="primary"
              disabled={submitting || !codeValue.trim()}
              loading={submitting}
              onClick={onSubmitCode}
            >
              {t('channel.auth.verifySubmit')}
            </Button>
          </div>
        </div>
      )}
      {cancelled && (
        <div className="channel-auth-cancelled" data-testid="channel-auth-cancelled">
          <Banner tone="info">{t('channel.auth.cancelled')}</Banner>
          <div className="channel-auth-actions">
            <Button appearance="secondary" data-testid="channel-auth-retry" onClick={onRetry}>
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
            <Button appearance="secondary" onClick={onRetry}>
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
  feishu,
  zh,
  bind,
  onApprovalRequired,
  onBound,
  onCancelRequested,
  onCancel,
  onRetry,
}: {
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  extension: string
  feishu: boolean
  zh: boolean
  bind: BotAuthBinding
  onApprovalRequired?: ((receipt: ProfileServiceReceipt) => void) | undefined
  onBound(receipt: Extract<ChannelAuthStepResult, { state: 'bound' }>): void
  onCancelRequested?(): void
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
  const newSession = 'kind' in bind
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
  const approvalIdRef = useRef<string>()
  const runIdRef = useRef(0)
  const submittingRef = useRef(false)
  const onApprovalRequiredRef = useRef(onApprovalRequired)
  onApprovalRequiredRef.current = onApprovalRequired
  const onBoundRef = useRef(onBound)
  onBoundRef.current = onBound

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
        bind,
      }).catch(() => undefined)
    },
    [bind, call],
  )

  const applyStep = useCallback(
    (next: ChannelAuthStepResult) => {
      attemptIdRef.current = next.attemptId
      terminalRef.current = isTerminalState(next.state)
      if (
        next.state === 'completed' ||
        next.state === 'device-code' ||
        (newSession && next.state === 'bound' && !next.sessionId)
      ) {
        setStep(undefined)
        setErrorText(tRef.current('channel.bot.unconfirmed'))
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
      if (next.state === 'bound') onBoundRef.current(next)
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
          bind,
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
            setErrorText(tRef.current(newSession ? 'channel.bot.unconfirmed' : 'channel.auth.failed'))
          })
      }, POLL_DELAY_MS)
    },
    [applyStep, bind, call, cancelAttempt, clearPoll, newSession],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: Each retry starts the same binding again.
  useEffect(() => {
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
      mode: 'qr',
      bind,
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
        setErrorText(tRef.current(newSession ? 'channel.bot.unconfirmed' : 'channel.auth.failed'))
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
  }, [applyStep, bind, call, cancelAttempt, clearPoll, extension, newSession, runNonce, schedulePoll])

  const expiresAt = step && (step.state === 'qr' || step.state === 'verify-code') ? step.expiresAt : undefined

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
        bind,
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
      setErrorText(t(newSession ? 'channel.bot.unconfirmed' : 'channel.auth.failed'))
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
    onCancelRequested?.()
    const attemptId = attemptIdRef.current
    if (!attemptId || terminalRef.current) {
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
    setCancelled(false)
    onRetry?.()
    setRunNonce((n) => n + 1)
  }

  return (
    <ChannelAuthStepView
      step={step}
      feishu={feishu}
      loading={loading}
      cancelled={cancelled}
      errorText={errorText}
      remaining={secondsUntil(expiresAt, nowMs)}
      newSession={newSession}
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
