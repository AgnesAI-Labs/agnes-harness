import { Button, Disclosure, Icon, renderRegion, SearchBar } from '@agnes/web-ui'
import { createElement, type ReactElement, useMemo, useState } from 'react'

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

type ProviderItem = Readonly<{
  key: string
  name: string
  hint: string
  badgeText: string
  searchText: string
  onClick: () => void
}>

function createCatalogItem(
  key: string,
  name: string,
  hint: string,
  onClick: () => void,
  badgeText?: string,
  keywords = '',
): ProviderItem {
  return {
    key,
    name,
    hint,
    badgeText: badgeText ?? (name.trim()[0] ?? '?').toUpperCase(),
    searchText: `${key} ${name} ${hint} ${keywords}`.toLocaleLowerCase(),
    onClick,
  }
}

function buildGatewayItems(
  agnesProvider: Provider | undefined,
  compatible: boolean,
  tr: (key: string) => string,
  select: (id: string, preset?: RelayPreset) => void,
): ProviderItem[] {
  return [
    ...(agnesProvider
      ? [
          createCatalogItem(agnesProvider.id, tr('accounts.agnesCn'), tr('accounts.agnesCnHint'), () =>
            select(agnesProvider.id),
          ),
          createCatalogItem(
            'agnes-ai:international',
            tr('accounts.agnesInternational'),
            tr('accounts.agnesInternationalHint'),
            () =>
              select('agnes-ai', {
                label: tr('accounts.agnesInternational'),
                baseUrl: AGNES_INTERNATIONAL_BASE_URL,
              }),
          ),
        ]
      : []),
    ...(compatible
      ? [
          createCatalogItem('preset:llm-sg', tr('accounts.llmSg'), tr('accounts.llmSgHint'), () =>
            select(COMPATIBLE_PROVIDER, { label: tr('accounts.llmSg'), baseUrl: LLM_SG_BASE_URL }),
          ),
        ]
      : []),
  ]
}

function buildRelayItems(
  relay: readonly Provider[],
  compatible: boolean,
  includeMore: boolean,
  tr: (key: string) => string,
  select: (id: string, preset?: RelayPreset) => void,
): ProviderItem[] {
  const presets = compatible
    ? RELAY_PRESETS.map(([id, baseUrl]) => {
        const preset = { label: tr(`accounts.preset.${id}`), baseUrl }
        return createCatalogItem(`preset:${id}`, preset.label, tr('accounts.relayHint'), () =>
          select(COMPATIBLE_PROVIDER, preset),
        )
      })
    : []
  return [
    ...(compatible
      ? [
          createCatalogItem(
            COMPATIBLE_PROVIDER,
            tr('accounts.custom'),
            tr('accounts.customHint'),
            () => select(COMPATIBLE_PROVIDER),
            'API',
            'ollama lm studio lmstudio vllm local self-hosted 本地 本地模型 私有化',
          ),
        ]
      : []),
    ...relay.map((provider) =>
      createCatalogItem(provider.id, provider.label, tr('accounts.relayHint'), () => select(provider.id)),
    ),
    ...presets,
    ...(includeMore
      ? [createCatalogItem('more', tr('accounts.moreProviders'), '…', () => select(''), '+')]
      : []),
  ]
}

function buildProviderCatalog(
  providers: readonly Provider[],
  tr: (key: string) => string,
  select: (id: string, preset?: RelayPreset) => void,
  includeMore: boolean,
) {
  const directItem = (provider: Provider) =>
    createCatalogItem(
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
    )
  const { popular, relay, more } = groupProviders(providers)
  const compatible = providers.some((provider) => provider.id === COMPATIBLE_PROVIDER)
  const agnesProvider = popular.find((provider) => provider.id === 'agnes-ai')
  const directProviders = popular.filter((provider) => provider.id !== 'agnes-ai')
  return {
    gateways: buildGatewayItems(agnesProvider, compatible, tr, select),
    direct: directProviders.map(directItem),
    relays: buildRelayItems(relay, compatible, includeMore, tr, select),
    more: more.map(directItem),
  }
}

function renderProviderRow(entry: ProviderItem): ReactElement {
  return createElement(
    Button,
    {
      key: entry.key,
      htmlType: 'button',
      appearance: 'ghost',
      className: 'account-provider-row',
      onClick: entry.onClick,
      'data-provider': entry.key,
    },
    createElement('span', { className: 'account-provider-badge', 'aria-hidden': 'true' }, entry.badgeText),
    createElement(
      'span',
      { className: 'account-provider-row-copy' },
      createElement('strong', {}, entry.name),
      createElement('small', { className: 'account-provider-tagline' }, entry.hint),
    ),
    createElement(Icon, { name: 'chevron-right', className: 'account-provider-chevron' }),
  )
}

function renderProviderSection(
  testId: string,
  label: string,
  items: readonly ProviderItem[],
  className = 'account-provider-section',
): ReactElement | false {
  if (!items.length) return false
  return createElement(
    'section',
    { className, 'data-testid': testId },
    createElement(
      'div',
      { className: 'account-provider-section-head' },
      createElement('p', { className: 'account-provider-group-label' }, label),
    ),
    createElement('div', { className: 'account-provider-choices' }, ...items.map(renderProviderRow)),
  )
}

function ProviderCatalogPicker({
  providers,
  tr,
  select,
  includeMore,
}: {
  providers: readonly Provider[]
  tr: (key: string) => string
  select: (id: string, preset?: RelayPreset) => void
  includeMore: boolean
}): ReactElement {
  const [query, setQuery] = useState('')
  const catalog = useMemo(
    () => buildProviderCatalog(providers, tr, select, includeMore),
    [providers, tr, select, includeMore],
  )
  const needle = query.trim().toLocaleLowerCase()
  const filtered = useMemo(() => {
    if (!needle) return null
    return [...catalog.gateways, ...catalog.direct, ...catalog.relays, ...catalog.more].filter((entry) =>
      entry.searchText.includes(needle),
    )
  }, [catalog, needle])
  const searchPlaceholder =
    tr('accounts.searchPlaceholder') === 'accounts.searchPlaceholder'
      ? 'Search providers…'
      : tr('accounts.searchPlaceholder')
  const searchEmpty =
    tr('accounts.searchEmpty') === 'accounts.searchEmpty'
      ? 'No matching providers.'
      : tr('accounts.searchEmpty')
  return createElement(
    'div',
    { className: 'account-provider-groups', 'data-testid': 'account-provider-picker' },
    createElement(
      'div',
      {
        className: 'account-provider-search',
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === 'Escape' && query) {
            event.preventDefault()
            event.stopPropagation()
            setQuery('')
          }
        },
      },
      createElement(SearchBar, {
        label: searchPlaceholder,
        placeholder: searchPlaceholder,
        value: query,
        onChange: setQuery,
        'data-testid': 'provider-search',
      }),
    ),
    filtered
      ? filtered.length > 0
        ? createElement(
            'section',
            { className: 'account-provider-section', 'data-testid': 'account-search-results' },
            createElement(
              'div',
              { className: 'account-provider-choices' },
              ...filtered.map(renderProviderRow),
            ),
          )
        : createElement('p', { className: 'account-provider-empty', role: 'status' }, searchEmpty)
      : createElement(
          'div',
          { className: 'account-provider-sections' },
          renderProviderSection('account-gateways', tr('accounts.gatewaysHeading'), catalog.gateways),
          renderProviderSection('account-direct-providers', tr('accounts.directHeading'), catalog.direct),
          renderProviderSection(
            'account-relays',
            tr('accounts.relays'),
            catalog.relays,
            'account-provider-section account-provider-relays',
          ),
          catalog.more.length > 0 &&
            createElement(
              Disclosure,
              {
                variant: 'plain',
                summary: tr('accounts.moreProviders'),
                meta: String(catalog.more.length),
                'data-testid': 'account-more-providers',
              },
              createElement(
                'div',
                { className: 'account-provider-choices' },
                ...catalog.more.map(renderProviderRow),
              ),
            ),
        ),
  )
}

/**
 * The first step of adding an account: searchable uniform monochrome list grouped into
 * recommended gateways, direct model providers, compatible relays, and additional providers.
 */
export function providerTiles(
  providers: readonly Provider[],
  tr: (key: string) => string,
  select: (id: string, preset?: RelayPreset) => void,
  quick = false,
  includeMore = false,
): ReactElement {
  if (quick) {
    const catalog = buildProviderCatalog(providers, tr, select, false)
    const quickItems = [...catalog.gateways.slice(0, 1), ...catalog.direct.slice(0, 3)]
    return createElement(
      'div',
      { className: 'account-provider-groups' },
      createElement(
        'div',
        { className: 'account-provider-choices' },
        ...quickItems.map(renderProviderRow),
        renderProviderRow({
          key: 'more',
          name: tr('accounts.moreProviders'),
          hint: '…',
          badgeText: '+',
          searchText: '',
          onClick: () => select(''),
        }),
      ),
    )
  }
  return createElement(ProviderCatalogPicker, { providers, tr, select, includeMore })
}

/** Empty accounts screen shows one calm card with primary Add account action + optional local demo link. */
export function accountWelcome(
  _providers: readonly Provider[],
  _tr: (key: string) => string,
  _pick: (id: string, preset?: RelayPreset) => void,
  close: () => void,
) {
  return {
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
