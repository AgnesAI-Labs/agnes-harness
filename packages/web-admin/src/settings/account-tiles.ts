import { Button, Disclosure, providerHue, renderRegion } from '@agnes/web-ui'
import { createElement, type ReactElement } from 'react'

type Provider = Readonly<{ id: string; label: string; authMethods?: readonly string[] }>

/**
 * The providers most people connect, in the order they are offered. Agnes AI is always first; the
 * rest of what the backend offers follows under "More providers".
 */
const POPULAR_PROVIDERS = [
  'agnes-ai',
  'deepseek',
  'openai',
  'anthropic',
  'google',
  'qwen',
  'moonshot',
  'zai',
] as const
/** A short remainder is listed with the others; a fold is only worth it for a long one. */
const FOLD_REMAINDER_FROM = 4
/** Any OpenAI chat-completions server at an address the person gives; it has a tile of its own. */
export const COMPATIBLE_PROVIDER = 'openai-compatible'
/** Backend providers that are relays, offered beside the relay presets. */
const RELAY_PROVIDERS = ['openrouter'] as const

/**
 * Agnes AI runs a China gateway (the provider's default address) and an international one. Keys are
 * issued per gateway, so the international choice is the same provider with its own address filled in.
 */
const AGNES_INTERNATIONAL_BASE_URL = 'https://apihub.agnes-ai.com/v1'
/** llm.sg serves many vendors' models behind one OpenAI-compatible address; its key lists them all. */
const LLM_SG_BASE_URL = 'https://api.llm.sg/v1'

/** Where to create a key for each gateway that has a console of its own, matched by address. */
const KEY_CONSOLES = [
  ['llm.sg', 'https://www.llm.sg/'],
  ['agnes-ai.com', 'https://apihub.agnes-ai.com/'],
  ['agnes-ai.cn', 'https://api.agnes-ai.cn/'],
] as const

/**
 * The page that issues keys for the account being set up, from the address it connects to. An
 * Agnes AI account without a usable address uses the China gateway, the provider's default. Any
 * other provider has none, and the form explains where keys come from instead.
 */
export function keyConsoleUrl(provider: string, baseUrl: string): string | undefined {
  let host = ''
  try {
    host = new URL(baseUrl).hostname
  } catch {
    // An address still being typed matches no gateway.
  }
  const found = KEY_CONSOLES.find(([domain]) => host === domain || host.endsWith(`.${domain}`))
  if (found) return found[1]
  return provider === 'agnes-ai' ? 'https://api.agnes-ai.cn/' : undefined
}

/** A gateway with a key console of its own gets a link to it in place of the general key help. */
export function syncKeyConsole(provider: string, baseUrl: string): void {
  const link = document.getElementById('config-key-console')
  const help = document.getElementById('config-key-help-toggle')
  if (!(link instanceof HTMLAnchorElement) || !help) return
  const url = keyConsoleUrl(provider, baseUrl)
  if (url) link.href = url
  link.hidden = !url
  help.hidden = !!url
}

/** A relay is not a provider of its own: it fills the compatible form's address and account name. */
export type RelayPreset = Readonly<{ label: string; baseUrl: string }>
const RELAY_PRESETS = [
  ['siliconflow', 'https://api.siliconflow.cn/v1'],
  ['302ai', 'https://api.302.ai/v1'],
  ['aihubmix', 'https://aihubmix.com/v1'],
  ['volcengine-ark', 'https://ark.cn-beijing.volces.com/api/v3'],
  ['dashscope', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
] as const

/** Split the backend's providers into the popular ones, in their fixed order, the relays and the rest. */
export function groupProviders<T extends { id: string }>(
  providers: readonly T[],
): { popular: T[]; relay: T[]; more: T[] } {
  const popular = POPULAR_PROVIDERS.flatMap((id) => providers.filter((provider) => provider.id === id))
  const relay = RELAY_PROVIDERS.flatMap((id) => providers.filter((provider) => provider.id === id))
  const more = providers.filter(
    (provider) =>
      !popular.includes(provider) && !relay.includes(provider) && provider.id !== COMPATIBLE_PROVIDER,
  )
  return more.length < FOLD_REMAINDER_FROM
    ? { popular: [...popular, ...more], relay, more: [] }
    : { popular, relay, more }
}

/**
 * The first step of adding an account: structured into three clear layers —
 * 1) Recommended aggregator gateways (Agnes AI China, Agnes AI International, llm.sg)
 * 2) Direct model vendor providers with branded monogram badges (DeepSeek, OpenAI, Anthropic, …)
 * 3) Custom OpenAI-compatible endpoint & third-party relays, plus a fold for additional providers.
 */
export function providerTiles(
  providers: readonly Provider[],
  tr: (key: string) => string,
  select: (id: string, preset?: RelayPreset) => void,
  quick = false,
  includeMore = false,
): ReactElement {
  const tile = (
    key: string,
    name: string,
    hint: string,
    onClick: () => void,
    options?: { featured?: boolean; badgeId?: string; badgeText?: string; domain?: string },
  ) =>
    createElement(
      Button,
      {
        key,
        htmlType: 'button',
        onClick,
        'data-provider': key,
        ...(options?.featured ? { 'data-featured': 'true' } : {}),
      },
      createElement(
        'span',
        { className: 'account-provider-tile-head' },
        createElement(
          'span',
          {
            className: 'account-provider-badge',
            'data-hue': String(providerHue(options?.badgeId ?? key)),
            'aria-hidden': 'true',
          },
          options?.badgeText ?? (name.trim()[0] ?? '?').toUpperCase(),
        ),
        createElement('strong', {}, name),
      ),
      createElement('small', { className: 'account-provider-tagline' }, hint),
      options?.domain
        ? createElement('span', { className: 'account-provider-domain' }, options.domain)
        : null,
    )
  const directProviderTile = (provider: Provider) =>
    tile(
      provider.id,
      provider.label,
      tr(
        provider.id === 'agnes-ai'
          ? 'accounts.agnesCnHint'
          : (provider.authMethods ?? []).includes('oauth')
            ? 'accounts.directKeyOrLoginHint'
            : 'accounts.directKeyHint',
      ),
      () => select(provider.id),
      {
        featured: provider.id === 'agnes-ai',
        badgeId: provider.id,
        ...(provider.id === 'agnes-ai' ? { domain: 'api.agnes-ai.cn' } : {}),
      },
    )
  const agnesChina = (provider: Provider) =>
    tile(provider.id, tr('accounts.agnesCn'), tr('accounts.agnesCnHint'), () => select(provider.id), {
      featured: true,
      badgeId: 'agnes-ai',
      domain: 'api.agnes-ai.cn',
    })
  const agnesInternational = () => {
    const preset = { label: tr('accounts.agnesInternational'), baseUrl: AGNES_INTERNATIONAL_BASE_URL }
    return tile(
      'agnes-ai:international',
      preset.label,
      tr('accounts.agnesInternationalHint'),
      () => select('agnes-ai', preset),
      { featured: true, badgeId: 'agnes-ai-intl', domain: 'apihub.agnes-ai.com' },
    )
  }
  const { popular, relay, more } = groupProviders(providers)
  const compatible = !quick && providers.some((provider) => provider.id === COMPATIBLE_PROVIDER)
  /** llm.sg is an OpenAI-compatible gateway, so it is offered only where that form is. */
  const llmSg = () => {
    const preset = { label: tr('accounts.llmSg'), baseUrl: LLM_SG_BASE_URL }
    return tile(
      'preset:llm-sg',
      preset.label,
      tr('accounts.llmSgHint'),
      () => select(COMPATIBLE_PROVIDER, preset),
      { featured: true, badgeId: 'llm-sg', domain: 'api.llm.sg' },
    )
  }
  if (quick) {
    return createElement(
      'div',
      { className: 'account-provider-groups' },
      createElement(
        'div',
        { className: 'account-provider-choices' },
        ...popular
          .slice(0, 4)
          .map((provider) =>
            provider.id === 'agnes-ai' ? agnesChina(provider) : directProviderTile(provider),
          ),
        tile('more', tr('accounts.moreProviders'), '…', () => select(''), { badgeText: '+' }),
      ),
    )
  }
  const agnesProvider = popular.find((provider) => provider.id === 'agnes-ai')
  const directProviders = popular.filter((provider) => provider.id !== 'agnes-ai')
  const gateways = [
    ...(agnesProvider ? [agnesChina(agnesProvider), agnesInternational()] : []),
    ...(compatible ? [llmSg()] : []),
  ]
  const presets = compatible
    ? RELAY_PRESETS.map(([id, baseUrl]) => {
        const preset = { label: tr(`accounts.preset.${id}`), baseUrl }
        return tile(
          `preset:${id}`,
          preset.label,
          tr('accounts.relayHint'),
          () => select(COMPATIBLE_PROVIDER, preset),
          { badgeId: id },
        )
      })
    : []
  const relayTiles = [
    ...(compatible
      ? [
          tile(
            COMPATIBLE_PROVIDER,
            tr('accounts.custom'),
            tr('accounts.customHint'),
            () => select(COMPATIBLE_PROVIDER),
            { badgeId: COMPATIBLE_PROVIDER, badgeText: 'API' },
          ),
        ]
      : []),
    ...relay.map((provider) =>
      tile(provider.id, provider.label, tr('accounts.relayHint'), () => select(provider.id), {
        badgeId: provider.id,
      }),
    ),
    ...presets,
    ...(includeMore
      ? [tile('more', tr('accounts.moreProviders'), '…', () => select(''), { badgeText: '+' })]
      : []),
  ]
  return createElement(
    'div',
    { className: 'account-provider-groups' },
    gateways.length > 0 &&
      createElement(
        'section',
        {
          className: 'account-provider-section account-provider-section--featured',
          'data-testid': 'account-gateways',
        },
        createElement(
          'div',
          { className: 'account-provider-section-head' },
          createElement('p', { className: 'account-provider-group-label' }, tr('accounts.gatewaysHeading')),
          createElement('span', { className: 'account-provider-group-desc' }, tr('accounts.gatewaysDesc')),
        ),
        createElement(
          'div',
          { className: 'account-provider-choices account-provider-choices--featured' },
          ...gateways,
        ),
      ),
    directProviders.length > 0 &&
      createElement(
        'section',
        { className: 'account-provider-section', 'data-testid': 'account-direct-providers' },
        createElement(
          'div',
          { className: 'account-provider-section-head' },
          createElement('p', { className: 'account-provider-group-label' }, tr('accounts.directHeading')),
          createElement('span', { className: 'account-provider-group-desc' }, tr('accounts.directDesc')),
        ),
        createElement(
          'div',
          { className: 'account-provider-choices' },
          ...directProviders.map(directProviderTile),
        ),
      ),
    relayTiles.length > 0 &&
      createElement(
        'section',
        { className: 'account-provider-section account-provider-relays', 'data-testid': 'account-relays' },
        createElement(
          'div',
          { className: 'account-provider-section-head' },
          createElement('p', { className: 'account-provider-group-label' }, tr('accounts.relays')),
          createElement('span', { className: 'account-provider-group-desc' }, tr('accounts.relaysDesc')),
        ),
        createElement('div', { className: 'account-provider-choices' }, ...relayTiles),
      ),
    more.length > 0 &&
      createElement(
        Disclosure,
        {
          variant: 'plain',
          summary: tr('accounts.moreProviders'),
          meta: String(more.length),
          'data-testid': 'account-more-providers',
        },
        createElement('div', { className: 'account-provider-choices' }, ...more.map(directProviderTile)),
      ),
  )
}

/** Welcome shortcuts show the full 3-tier stratified provider wall directly without extra hops. */
export function accountWelcome(
  providers: readonly Provider[],
  tr: (key: string) => string,
  pick: (id: string, preset?: RelayPreset) => void,
  close: () => void,
) {
  return {
    providerChoices: providerTiles(providers, tr, pick, false, false),
    onDemo: () => {
      close()
      document.querySelector<HTMLButtonElement>('#new')?.click()
    },
  }
}

/** Lazily renders `#config-provider-choices` on demand and skips redundant mounts when locale and catalog match. */
export function createProviderChoicesRenderer(getHost: () => HTMLElement | undefined) {
  let lastHost: HTMLElement | undefined
  let lastKey = ''
  return {
    reset: () => {
      lastKey = ''
    },
    render: (
      providers: readonly Provider[],
      tr: (key: string) => string,
      onSelect: (id: string, preset?: RelayPreset) => void,
    ) => {
      const host = getHost()
      if (!host) return
      const key = `${document.documentElement.lang || 'en'}|${providers.map((p) => p.id).join(',')}`
      if (lastHost === host && lastKey === key && host.childElementCount > 0) return
      lastHost = host
      lastKey = key
      renderRegion(host, providerTiles(providers, tr, onSelect))
    },
  }
}

/** A new account is named after its provider; a second one of the same provider gets a number. */
export function defaultAccountLabel(base: string, taken: readonly string[]): string {
  for (let index = 1; base; index++) {
    const label = index === 1 ? base : `${base} ${index}`
    if (!taken.includes(label)) return label
  }
  return base
}

/**
 * Entering a key asks for it to be checked: run `test` once the input settles. A newer call, or
 * `cancel`, replaces the pending one, so a half-entered key is never sent.
 */
export function settledTest(test: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    cancel: () => clearTimeout(timer),
    schedule(delay: number) {
      clearTimeout(timer)
      timer = setTimeout(test, delay)
    },
  }
}

/** Resolves the display label for the account header, preserving known gateway/relay preset names. */
export function resolveDisplayProviderLabel(
  provider: Readonly<{ id: string; label: string }> | undefined,
  baseUrl: string,
  tr: (key: string) => string,
): string {
  if (!provider) return ''
  const normalized = baseUrl.trim().replace(/\/+$/, '').toLowerCase()
  if (provider.id === COMPATIBLE_PROVIDER) {
    if (normalized === LLM_SG_BASE_URL.toLowerCase()) return tr('accounts.llmSg')
    const relay = RELAY_PRESETS.find(([, url]) => url.toLowerCase() === normalized)
    if (relay) return tr(`accounts.preset.${relay[0]}`)
  }
  if (provider.id === 'agnes-ai') {
    if (normalized === AGNES_INTERNATIONAL_BASE_URL.toLowerCase()) return tr('accounts.agnesInternational')
    if (normalized === 'https://api.agnes-ai.cn/v1') return tr('accounts.agnesCn')
  }
  return provider.label
}

/**
 * A new account's dialog names the step on screen ("Add account", then "Connect <provider>") above
 * a two-step indicator; an account being edited keeps its own title and shows no steps.
 */
export function syncAccountHeading(
  title: HTMLElement | undefined,
  step: 'provider' | 'connection',
  editing: boolean,
  inline: boolean,
  provider: string,
  tr: (key: string, vars?: Record<string, string>) => string,
): void {
  const steps = document.getElementById('config-account-steps')
  if (steps) steps.hidden = editing || inline
  if (title && !editing)
    title.textContent =
      step === 'provider'
        ? tr('settings.account.addTitle')
        : tr('settings.account.connectTitle', { provider })
}
