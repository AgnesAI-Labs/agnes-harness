import type { ConfigProvider } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { Button, Icon, renderRegion } from '@agnes/web-ui'
import {
  detectGatewayKeyMismatch,
  RELAY_SWITCH_TARGETS,
  type RelayKeyDetection,
  type RelaySwitchTarget,
} from './account-smart-defaults.js'

export type RelayGuideInput = {
  provider: ConfigProvider | undefined
  providers: readonly ConfigProvider[]
  apiKey: string
  authFailed: boolean
  oauth: boolean
  disabled: boolean
  step: 'provider' | 'connection'
  onSwitch(target: RelaySwitchTarget, detection: RelayKeyDetection): void
}

/**
 * Renders an inline plain-language guidance card directly beneath the API Key field whenever a
 * direct vendor card receives an aggregator/relay token, offering one-click switching that keeps
 * the pasted key intact.
 */
export function accountRelayGuide(getHost: () => HTMLElement | undefined) {
  return {
    sync(input: RelayGuideInput): RelayKeyDetection | undefined {
      const host = getHost()
      if (!host) return undefined
      const detection =
        input.step === 'connection' && !input.oauth && input.provider
          ? detectGatewayKeyMismatch(input.provider.id, input.apiKey, input.authFailed)
          : undefined
      if (!detection || !input.provider) {
        host.hidden = true
        renderRegion(host, null)
        return undefined
      }
      const availableTargets = RELAY_SWITCH_TARGETS.filter((target) =>
        input.providers.some((provider) => provider.id === target.providerId),
      )
      if (availableTargets.length === 0) {
        host.hidden = true
        renderRegion(host, null)
        return undefined
      }
      const wasHidden = host.hidden
      host.hidden = false
      const bodyKey = detection.authFailed ? 'accounts.relayGuide.authFailedBody' : 'accounts.relayGuide.body'
      renderRegion(
        host,
        <div className="account-relay-guide" data-testid="account-relay-guide" role="status">
          <div className="account-relay-guide-head">
            <span className="account-relay-guide-icon" aria-hidden="true">
              <Icon name="sparkles" size={16} />
            </span>
            <div className="account-relay-guide-copy">
              <strong>{tr('accounts.relayGuide.title')}</strong>
              <p>{tr(bodyKey, { provider: input.provider.label })}</p>
            </div>
          </div>
          <div className="account-relay-guide-actions">
            {availableTargets.map((target) => (
              <Button
                key={target.id}
                size="small"
                appearance={target.id === 'agnes-cn' ? 'primary' : 'secondary'}
                htmlType="button"
                disabled={input.disabled}
                data-testid={`relay-switch-${target.id}`}
                onClick={() => input.onSwitch(target, detection)}
              >
                {tr(target.labelKey)}
              </Button>
            ))}
          </div>
        </div>,
      )
      if (wasHidden && typeof host.scrollIntoView === 'function')
        queueMicrotask(() => host.scrollIntoView({ block: 'nearest' }))
      return detection
    },
  }
}
