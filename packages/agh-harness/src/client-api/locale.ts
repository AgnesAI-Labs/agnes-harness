/**
 * capability: client_api:locale（客户端本地化注册面）
 *
 * 能力名：client_api:locale
 *
 * 做什么：允许插件在运行时注册某个 locale 的词条字典（可带 namespace），并按当前 locale
 *        提供带回退链的翻译、占位符插值、按 count 选择复数形式和 locale 切换通知。
 *
 * 源码里的调用形态（dsh 插件 lib/locales.js 与 lib/index.js 里的 ctx.locale 用法）：
 *        ctx.locale.register({ locale: 'ru-RU', namespace: 'russian-lang', messages: {...} })
 *        ctx.locale.t('russian-lang.settings.title')
 *        ctx.locale.setLocale('ru-RU')
 *        ctx.locale.plural('russian-lang.files', 5, { count: 5 })
 *
 * 为什么现有插件面替代不了：包元数据里的 agnes.metadata.locales 与 agnesDocs 只在打包期
 *        确定，服务的是插件自身的展示文案；它既不能在运行时追加词条，也没有 locale 回退链、
 *        复数规则和切换广播。命令行接口与工具接口同样不承载界面词条，因此无法替代这一面。
 */

export type LocaleMessages = { [key: string]: string | LocaleMessages };

export interface LocaleBundle {
  locale: string;
  namespace?: string;
  messages: LocaleMessages;
}

export interface LocaleTranslateParams {
  [key: string]: string | number | boolean | null | undefined;
}

export interface LocaleApi {
  register(bundle: LocaleBundle): () => void;
  setLocale(locale: string): void;
  getLocale(): string;
  available(): string[];
  t(key: string, params?: LocaleTranslateParams): string;
  plural(key: string, count: number, params?: LocaleTranslateParams): string;
  onChange(listener: (locale: string) => void): () => void;
}

export function normalizeLocale(value: string): string {
  const raw = String(value ?? '')
    .trim()
    .replace(/_/g, '-');
  if (!raw) return '';
  const [language = '', ...rest] = raw.split('-');
  const lower = language.toLowerCase();
  if (!lower) return '';
  const script = rest.find((part) => part.length === 4);
  const region = rest.find((part) => part.length === 2 || part.length === 3);
  const parts = [lower];
  if (script) parts.push(script.charAt(0).toUpperCase() + script.slice(1).toLowerCase());
  if (region) parts.push(region.toUpperCase());
  return parts.join('-');
}

export function languageOf(locale: string): string {
  const normalized = normalizeLocale(locale);
  return normalized ? normalized.split('-')[0] : '';
}

export function flattenMessages(
  messages: LocaleMessages,
  prefix = '',
  out: Map<string, string> = new Map<string, string>(),
): Map<string, string> {
  for (const [rawKey, value] of Object.entries(messages ?? {})) {
    const key = prefix ? prefix + '.' + rawKey : rawKey;
    if (value && typeof value === 'object') {
      flattenMessages(value as LocaleMessages, key, out);
    } else if (typeof value === 'string') {
      out.set(key, value);
    }
  }
  return out;
}

export function interpolate(template: string, params?: LocaleTranslateParams): string {
  if (!params) return template;
  return String(template).replace(/\{(\w+)\}/g, (match, key) => {
    const value = params[key];
    return value === undefined || value === null ? match : String(value);
  });
}

export function pluralCategory(locale: string, count: number): string {
  const normalized = normalizeLocale(locale) || 'en';
  try {
    return new Intl.PluralRules(normalized).select(Number(count));
  } catch (error) {
    // 运行环境缺少该 locale 的复数规则时退回 other，保证调用方始终拿到字符串。
    void error;
    return 'other';
  }
}

export class LocaleRegistry implements LocaleApi {
  readonly #bundles = new Map<string, Map<string, string>>();
  readonly #listeners = new Set<(locale: string) => void>();
  #locale: string;

  constructor(initialLocale = 'en') {
    this.#locale = normalizeLocale(initialLocale) || 'en';
  }

  register(bundle: LocaleBundle): () => void {
    if (!bundle || typeof bundle !== 'object') {
      throw new Error('[agh] locale.register: bundle is required');
    }
    const locale = normalizeLocale(bundle.locale);
    if (!locale) throw new Error('[agh] locale.register: locale is required');
    const namespace = String(bundle.namespace ?? '').trim();
    const flat = flattenMessages(bundle.messages ?? {}, namespace);
    if (flat.size === 0) {
      throw new Error('[agh] locale.register: ' + locale + ' carries no messages');
    }
    let table = this.#bundles.get(locale);
    if (!table) {
      table = new Map<string, string>();
      this.#bundles.set(locale, table);
    }
    const added = new Map<string, string | undefined>();
    for (const [key, value] of flat) {
      added.set(key, table.get(key));
      table.set(key, value);
    }
    return () => {
      const current = this.#bundles.get(locale);
      if (!current) return;
      for (const [key, previous] of added) {
        if (previous === undefined) current.delete(key);
        else current.set(key, previous);
      }
      if (current.size === 0) this.#bundles.delete(locale);
    };
  }

  setLocale(locale: string): void {
    const next = normalizeLocale(locale) || 'en';
    if (next === this.#locale) return;
    this.#locale = next;
    for (const listener of [...this.#listeners]) {
      try {
        listener(next);
      } catch (error) {
        // 订阅方异常不能打断 locale 切换，错误交回调用方自己的日志通道。
        void error;
      }
    }
  }

  getLocale(): string {
    return this.#locale;
  }

  available(): string[] {
    return [...this.#bundles.keys()].sort();
  }

  t(key: string, params?: LocaleTranslateParams): string {
    const template = this.#lookup(String(key ?? ''));
    if (template === undefined) return String(key ?? '');
    return interpolate(template, params);
  }

  plural(key: string, count: number, params?: LocaleTranslateParams): string {
    const value = Number(count);
    const merged: LocaleTranslateParams = { ...(params ?? {}), count: value };
    const category = pluralCategory(this.#locale, value);
    const exact = this.#lookup(key + '.' + category);
    if (exact !== undefined) return interpolate(exact, merged);
    const other = this.#lookup(key + '.other');
    if (other !== undefined) return interpolate(other, merged);
    return this.t(key, merged);
  }

  onChange(listener: (locale: string) => void): () => void {
    if (typeof listener !== 'function') return () => {};
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  dispose(): void {
    this.#bundles.clear();
    this.#listeners.clear();
  }

  #lookup(key: string): string | undefined {
    for (const locale of this.#chain()) {
      const value = this.#bundles.get(locale)?.get(key);
      if (typeof value === 'string') return value;
    }
    return undefined;
  }

  #chain(): string[] {
    const chain: string[] = [];
    for (const locale of [this.#locale, languageOf(this.#locale), 'en']) {
      if (locale && !chain.includes(locale)) chain.push(locale);
    }
    return chain;
  }
}

export function createLocaleApi(initialLocale = 'en'): LocaleApi & { dispose(): void } {
  return new LocaleRegistry(initialLocale);
}

export interface LocaleHost {
  locale?: LocaleApi;
  effect?: (dispose: () => void) => void;
}

export const name = 'client-api-locale';

export function apply(ctx: LocaleHost): void {
  if (ctx.locale) return;
  const api = createLocaleApi();
  ctx.locale = api;
  ctx.effect?.(() => {
    api.dispose();
  });
}
