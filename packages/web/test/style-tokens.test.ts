/**
 * `style.css` 的 token 门禁。
 *
 * 把语义 token 与主题约定变成可执行断言，让下面几类回归无法通过测试：
 *
 *   1. 深浅任一主题的文字对比度掉到 4.5:1 以下；
 *   2. 组件层（非 token 规则）又冒出裸色值；
 *   3. 最弱一档文字色被用到提示文案或可点控件上；
 *   4. 语义 token 又变成"声明了没人用"的空转词汇；
 *   5. 深浅两套 token 不再成对；
 *   6. 组件规则直接引用基础色层（`--agnes-color-*`），越过语义层；
 *   7. 组件规则引用了不存在的 token（var() 声明失效，background 之类会静默变透明）。
 *
 * 不引入 CSS 解析依赖：这里只需要"规则 → 声明"这一层结构，自写的最小解析器够用，
 * 且下面是显式断言而不是静默跳过——解析退化（规则数异常）本身就会红。
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { readUiCss, readWebStyleSource } from '../../../tools/web-style-source.mjs'

const packageDirectory = process.cwd().endsWith('/packages/web')
  ? process.cwd()
  : resolve(process.cwd(), 'packages/web')
const stylePath = resolve(packageDirectory, 'public', 'style.css')

type Rule = { selector: string; body: string; atContext: string | null; line: number }

let rules: Rule[] = []

/** 去掉注释但保留换行，报错里的行号才仍然是原文件行号。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
}

function parseRules(source: string): Rule[] {
  const found: Rule[] = []
  // Rules are emitted in source order, including nested layers. Count each newline only once.
  let line = 1
  let cursor = 0
  const lineAt = (index: number) => {
    while (cursor < index) {
      if (source[cursor] === '\n') line++
      cursor++
    }
    return line
  }
  const walk = (start: number, end: number, atContext: string | null): void => {
    let i = start
    while (i < end) {
      const open = source.indexOf('{', i)
      if (open === -1 || open >= end) break
      const prelude = source.slice(i, open)
      const selector = prelude.slice(prelude.lastIndexOf(';') + 1).trim()
      let depth = 0
      let close = open
      for (; close < end; close += 1) {
        if (source[close] === '{') depth += 1
        else if (source[close] === '}') {
          depth -= 1
          if (depth === 0) break
        }
      }
      if (selector.startsWith('@'))
        walk(open + 1, close, selector.startsWith('@layer ') ? atContext : selector)
      else found.push({ selector, body: source.slice(open + 1, close), atContext, line: lineAt(i) })
      i = close + 1
    }
  }
  walk(0, source.length, null)
  return found
}

type Declaration = { property: string; value: string }

function declarationsOf(rule: Rule): Declaration[] {
  const out: Declaration[] = []
  for (const chunk of rule.body.split(';')) {
    const text = chunk.trim()
    if (!text) continue
    const colon = text.indexOf(':')
    if (colon <= 0) continue
    out.push({
      property: text.slice(0, colon).trim(),
      value: text
        .slice(colon + 1)
        .trim()
        .replace(/\s+/g, ' '),
    })
  }
  return out
}

// ── token 解析 ────────────────────────────────────────────────────────────

type Color = { rgb: [number, number, number]; alpha: number }
type Theme = 'light' | 'dark'
const PALETTE_OVERRIDES = ['linen', 'fjord', 'agnes'] as const
type PaletteOverride = (typeof PALETTE_OVERRIDES)[number]
type Palette = 'graphite' | PaletteOverride

const PALETTES: readonly Palette[] = ['graphite', ...PALETTE_OVERRIDES]

const isBaseColor = (name: string): boolean => name.startsWith('--agnes-color-')
const isThemedToken = (name: string): boolean =>
  (name.startsWith('--agnes-') && !isBaseColor(name)) || name.startsWith('--shadow-')

const lightTokens = new Map<string, string>()
const darkTokens = new Map<string, string>()
const paletteOverrides: Record<PaletteOverride, Record<Theme, Map<string, string>>> = {
  linen: { light: new Map(), dark: new Map() },
  fjord: { light: new Map(), dark: new Map() },
  agnes: { light: new Map(), dark: new Map() },
}
const paletteTokens: Record<Palette, Record<Theme, Map<string, string>>> = {
  graphite: { light: new Map(), dark: new Map() },
  linen: { light: new Map(), dark: new Map() },
  fjord: { light: new Map(), dark: new Map() },
  agnes: { light: new Map(), dark: new Map() },
}
const tokenSources = new Map<string, Map<string, string>>([
  [':root', lightTokens],
  ['.dark', darkTokens],
])
for (const name of PALETTE_OVERRIDES) {
  tokenSources.set(`:root[data-agnes-palette="${name}"]`, paletteOverrides[name].light)
  tokenSources.set(`.dark[data-agnes-palette="${name}"]`, paletteOverrides[name].dark)
}

function collectTokens(): void {
  for (const tokens of tokenSources.values()) tokens.clear()
  for (const rule of rules) {
    // 媒体查询里的 :root（reduced-motion 的 --transition）不属于主题 token 层。
    if (rule.atContext !== null) continue
    const tokens = tokenSources.get(
      rule.selector.split(',').some((part) => part.trim() === ':root') ? ':root' : rule.selector,
    )
    if (!tokens) continue
    for (const { property, value } of declarationsOf(rule)) {
      if (property.startsWith('--')) tokens.set(property, value)
    }
  }
  for (const [name, value] of lightTokens) if (!darkTokens.has(name)) darkTokens.set(name, value)
  paletteTokens.graphite.light = new Map(lightTokens)
  paletteTokens.graphite.dark = new Map(darkTokens)
  for (const name of PALETTE_OVERRIDES) {
    paletteTokens[name].light = new Map([...lightTokens, ...paletteOverrides[name].light])
    paletteTokens[name].dark = new Map([...darkTokens, ...paletteOverrides[name].dark])
  }
}

function hexToRgb(hex: string): [number, number, number] {
  let body = hex.replace('#', '')
  if (body.length === 3)
    body = body
      .split('')
      .map((c) => c + c)
      .join('')
  return [0, 2, 4].map((i) => Number.parseInt(body.slice(i, i + 2), 16)) as [number, number, number]
}

/** 只支持本文件里真实出现的写法：#rgb / #rrggbb / rgb(r g b) / rgb(r g b / n%)。 */
function parseColor(value: string): Color | null {
  const hex = value.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)
  if (hex) return { rgb: hexToRgb(hex[0]), alpha: 1 }
  const fn = value.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[/,]\s*([\d.]+)%)?\s*\)$/)
  if (!fn) return null
  return {
    rgb: [Number(fn[1]), Number(fn[2]), Number(fn[3])],
    alpha: fn[4] === undefined ? 1 : Number(fn[4]) / 100,
  }
}

function resolveColor(name: string, theme: Theme, palette: Palette = 'graphite', depth = 0): Color | null {
  const source = paletteTokens[palette][theme]
  const raw = source.get(name)
  if (raw === undefined) return null
  const direct = parseColor(raw)
  if (direct) return direct
  const alias = raw.match(/^var\((--[a-z0-9-]+)\)$/)
  const target = alias?.[1]
  if (target && depth < 10) return resolveColor(target, theme, palette, depth + 1)
  return null
}

function compositeOver(fg: Color, bg: Color): [number, number, number] {
  if (fg.alpha >= 1) return fg.rgb
  const out: [number, number, number] = [0, 0, 0]
  for (const i of [0, 1, 2] as const) out[i] = fg.rgb[i] * fg.alpha + bg.rgb[i] * (1 - fg.alpha)
  return out
}

const channel = (c: number): number => {
  const s = c / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

const luminance = (rgb: [number, number, number]): number =>
  0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])

function contrast(
  fgName: string,
  bgName: string,
  theme: Theme,
  opacity = 1,
  surfaceName = '--agnes-bg-popover',
  palette: Palette = 'graphite',
): number | null {
  const fg = resolveColor(fgName, theme, palette)
  const bg = resolveColor(bgName, theme, palette)
  if (!fg || !bg) return null
  const surface = resolveColor(surfaceName, theme, palette)
  if (!surface) return null
  const background = compositeOver(bg, surface)
  const a = luminance(compositeOver({ ...fg, alpha: fg.alpha * opacity }, { rgb: background, alpha: 1 }))
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

// ── 断言用的常量 ──────────────────────────────────────────────────────────

/** 正文级：任一主题下都不得低于 4.5:1。 */
const TEXT_PAIRS: Array<[string, string]> = [
  ['--agnes-text-primary', '--agnes-bg-page'],
  ['--agnes-text-secondary', '--agnes-bg-page'],
  ['--agnes-text-secondary', '--agnes-brand-emphasis-soft'],
  ['--agnes-text-tertiary', '--agnes-bg-page'],
  ['--agnes-text-tertiary', '--agnes-brand-emphasis-soft'],
  ['--agnes-text-tertiary', '--agnes-bg-hover'],
  ['--agnes-text-tertiary', '--agnes-bg-card'],
  ['--agnes-text-emphasis', '--agnes-bg-page'],
  ['--agnes-brand-primary', '--agnes-bg-page'],
  ['--agnes-brand-mark', '--agnes-bg-app-sidebar'],
  ['--agnes-brand-mark', '--agnes-bg-app-content'],
  ['--agnes-text-primary', '--agnes-bg-app-content'],
  ['--agnes-text-secondary', '--agnes-bg-app-content'],
  ['--agnes-text-tertiary', '--agnes-bg-app-content'],
  ['--agnes-button-outline-content', '--agnes-bg-page'],
  ['--agnes-input-content-strong', '--agnes-input-surface'],
  ['--agnes-button-primary-content', '--agnes-button-primary-bg'],
  ['--agnes-button-primary-content', '--agnes-button-primary-bg-hover'],
  ['--agnes-menu-active-text', '--agnes-menu-active-bg'],
  ['--agnes-status-warning-text', '--agnes-status-warning-bg'],
  ['--agnes-status-danger-text', '--agnes-status-danger-bg'],
  ['--agnes-status-success-text', '--agnes-bg-page'],
  ['--agnes-status-info-text', '--agnes-bg-page'],
  ['--agnes-status-warning-text', '--agnes-bg-page'],
  ['--agnes-text-inverse', '--agnes-status-danger-text'],
  ['--agnes-text-secondary', '--agnes-status-warning-bg'],
]

/** 占位符的下界：低于这个值就连"有提示"都看不出来。 */
const PLACEHOLDER_FLOOR = 2.8

/**
 * `--agnes-text-disabled` 的精确白名单：只允许出现在装饰性标签和明确禁用的控件上。
 * 新增使用点必须同步改这里——这份摩擦是刻意的。
 * `.user .node-label` 已随 DSH 对齐删除（DSH 的用户回合没有名字标签），故移出白名单。
 */
const TEXT_DISABLED_SELECTORS = [
  '#config-form .settings-rail-heading .eyebrow',
  '#config-form .config-detail-heading .eyebrow',
]

/**
 * 本产品没有消费点、且已在设计 §6.2 显式删除的语义 token 的"保留名单"。
 * 保持为空是目标：任何名字被加回来都会让 adoption 门禁提醒重新登记。
 * 玻璃面两档是公开主题 token（extension-api theme-tokens），皮肤仍可设置；
 * 账户表单的密钥帮助改用信息色后它们暂无本产品消费点。
 */
const RESERVED_TOKENS = new Set<string>(['--agnes-surface-glass-soft', '--agnes-surface-glass-hover'])

/** mask 的不透明停靠点不是主题色，按设计 §5.1 豁免。 */
const MASK_PROPERTIES = new Set(['mask', '-webkit-mask'])

/**
 * 不在 token 层定义、由 JS 运行时注入的自定义属性（`element.style.setProperty`）。
 * 新增使用点必须同步改这里——这份摩擦是刻意的。
 */
const DYNAMIC_CUSTOM_PROPERTIES = new Set([
  '--agh-desktop-sidebar-width', // navigation-resize.ts writes the live width; CSS falls back to the initial clamp.
  '--composer-flow-angle', // Registered with @property and animated by the composer border keyframes.
  // Measured native-sidebar width, set by backends/workbench.tsx on the iframe stage.
  '--backend-sidebar-right',
  '--agh-scroll-tab-index', // scroll-tabs.tsx positions the indicator by the selected tab's index.
  '--agh-segment-thumb-left', // web-ui/ui/segmented.tsx measures selection; .agh-segmented supplies initial geometry.
  '--agh-segment-thumb-width', // web-ui/ui/segmented.tsx updates the measured selection width.
  '--agh-slider-ratio', // web-ui/ui/stepped-slider.tsx writes the active step ratio; .agh-stepped-slider sets 0 initial value and fallback.
  '--session-view-thumb-left', // session-views.tsx measures the selected tab; .session-tabs defines the initial geometry.
  '--session-view-thumb-width', // session-views.tsx updates the thumb when selection or label width changes.
  '--usage-pct', // packages/web-conversation/src/usage.ts 的用量环，var() 自带 0% 回退
  '--workbench-width', // packages/web/src/workbench/dock.tsx 写入，var() 自带 320px 回退
  '--workbench-height', // packages/web/src/workbench/dock.tsx 写入，var() 自带 220px 回退
  '--workbench-tree-width', // packages/web-conversation/src/workbench/files-panel.tsx 写入拖动后的宽度，var() 自带 250px 回退
  '--workbench-gutter', // packages/web-conversation/src/workbench/files-preview.tsx 按行数位数写入，var() 自带 3ch 回退
  '--model-picker-room', // packages/web/src/model-picker.tsx 写入触发器上方的可用高度，var() 自带 100dvh 回退
])

function findRule(source: Rule[], selector: string | RegExp): Rule {
  const rule = source.find((candidate) => {
    const normalized = candidate.selector.replace(/\s+/g, ' ')
    return typeof selector === 'string' ? normalized === selector : selector.test(normalized)
  })
  if (!rule) throw new Error(`missing rule for ${selector}`)
  return rule
}

function checkScopedTokens(): Set<string> {
  const desktopSource = stripComments(
    readFileSync(resolve(packageDirectory, '../desktop/src/titlebar.css'), 'utf8'),
  )
  const desktopRules = parseRules(desktopSource)
  const mac = 'html[data-agh-desktop-chrome="mac"]'
  const macDesktop = desktopRules.filter(({ selector }) => selector.startsWith(mac))
  const localConversation = findRule(
    rules.filter(({ selector }) => selector.startsWith(mac)),
    /#main-content:not\(\[data-home-page\]\).*#conversation-shell:not\(:empty\)/,
  )
  const collapsedCaption = findRule(
    macDesktop,
    /body\[data-agnes-region="app"\]:where\(:not\(\[data-sidebar-layout="drawer"\]\)\)\.sidebar-collapsed:not\(/,
  )
  const dockedCaption = findRule(macDesktop, /:not\(\.sidebar-collapsed\).*#app-root > \.sidebar/)
  const localPane = findRule(
    parseRules(
      findRule(
        macDesktop,
        / body\[data-agnes-region="app"\]:where\(:not\(\[data-sidebar-layout="drawer"\]\)\):has\(\s*> #agh-desktop-chrome/,
      ).body,
    ),
    /^&:not\(\[data-agh-active-backend="cloud"\]\):has\(\s*> #app-root > #main-content\s*\)$/,
  )
  const homePage = findRule(rules, '.home-page')
  const settingsButton = findRule(
    rules,
    ':is(.settings-shell, .runtime-settings, #account-dialog) .agh-btn.agh-btn--sm:is(.agh-btn--primary, .agh-btn--secondary):not(.agh-btn--icon)',
  )
  const addAccount = findRule(
    rules,
    '#config #model-settings-pane .config-accounts-welcome #config-add-account',
  )
  const composerOutline = findRule(
    parseRules(
      findRule(
        rules,
        '#main-content:has(:where(#empty-state:not([hidden]) .empty-state-welcome)) #composer:not([data-outline-settled])',
      ).body,
    ),
    '&::before',
  )
  const tabs = findRule(rules, '.session-tabs-bar')
  const compactTabs = rules.find(
    (rule) =>
      rule.selector === '.session-tabs-bar' && rule.atContext === '@container topbar-row (max-width: 32rem)',
  )
  expect(compactTabs && declarationsOf(compactTabs)).toContainEqual({
    property: '--topbar-action-gap',
    value: 'var(--s12)',
  })
  expect(homePage.body).toContain('var(--home-page-top-inset, var(--home-page-top))')
  expect(declarationsOf(settingsButton)).toEqual(
    expect.arrayContaining([
      { property: 'padding', value: 'var(--s4) var(--settings-control-inline-padding, var(--s12))' },
      { property: 'border-radius', value: 'var(--settings-control-radius, var(--radius-sm))' },
    ]),
  )
  const scoped: Array<[string, Rule, Rule[]]> = [
    [
      '--agh-mac-caption-center',
      findRule(desktopRules, mac),
      [
        findRule(desktopRules, `${mac} #agh-desktop-chrome .agh-desktop-caption`),
        collapsedCaption,
        dockedCaption,
        localConversation,
        findRule(macDesktop, /#main-content\[data-home-page="mhs"\].*iframe\[name="agnes-harness-mhs"\]/),
      ],
    ],
    [
      '--agh-mac-sidebar-toggle-left',
      collapsedCaption,
      [
        collapsedCaption,
        findRule(
          parseRules(localConversation.body),
          '&.sidebar-collapsed > #app-root > #main-content > .topbar-row',
        ),
      ],
    ],
    [
      '--home-page-top-inset',
      findRule(parseRules(localPane.body), '& > #app-root > #main-content[data-home-page]'),
      [homePage],
    ],
    // report-problem-placement.test.ts checks that the rendered actions inherit from the tabs bar.
    ['--topbar-action-gap', tabs, [tabs, findRule(rules, '.topbar-actions')]],
    [
      '--empty-brand-mark-size',
      findRule(rules, '.empty-state-lockup'),
      [
        findRule(rules, '.empty-state-lockup .empty-brand-mark'),
        findRule(
          rules,
          '.empty-state-lockup[data-brand-playing]:has(.agnes-mark.empty-brand-mark) .empty-state-heading',
        ),
      ],
    ],
    ['--settings-control-inline-padding', addAccount, [settingsButton]],
    ['--settings-control-radius', addAccount, [settingsButton]],
    ['--flow-period', composerOutline, [composerOutline]],
  ]
  const source = rules.map((rule) => rule.body).join('\n') + desktopSource
  for (const [name, declaration, consumers] of scoped) {
    expect(
      declarationsOf(declaration).some(({ property }) => property === name),
      declaration.selector,
    ).toBe(true)
    const referenceCount = (body: string) =>
      [...body.matchAll(new RegExp(`var\\(\\s*${name}\\s*(?=[,)])`, 'g'))].length
    for (const consumer of consumers)
      expect(referenceCount(consumer.body), consumer.selector).toBeGreaterThan(0)
    expect(referenceCount(source), `${name} references outside its scope`).toBe(
      consumers.reduce((count, consumer) => count + referenceCount(consumer.body), 0),
    )
  }
  return new Set(scoped.map(([name]) => name))
}

/** Extract only `@layer tokens { ... }` from web-ui/src/tokens.css so antd bridge rules stay separate. */
function readUiTokenLayer(path: string): string {
  const source = stripComments(readFileSync(path, 'utf8'))
  const marker = '@layer tokens'
  const start = source.indexOf(marker)
  if (start === -1) return ''
  const open = source.indexOf('{', start)
  if (open === -1) return ''
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  return ''
}

beforeAll(async () => {
  rules = parseRules(
    stripComments(
      readWebStyleSource(stylePath) +
        readUiTokenLayer(resolve(packageDirectory, '../web-ui/src/tokens.css')) +
        readUiCss(resolve(packageDirectory, '../web-ui/src/components.css')) +
        readUiCss(resolve(packageDirectory, '../web-ui/src/native.css')) +
        readUiCss(resolve(packageDirectory, '../web-ui/src/doctor-groups.css')) +
        readUiCss(resolve(packageDirectory, '../web-ui/src/refinement.css')),
    ),
  )
  collectTokens()
})

describe('style.css token 门禁', () => {
  it('键盘聚焦的按钮与表单控件保留可见焦点规则', () => {
    const buttonFocus = rules.find((rule) =>
      rule.selector.split(',').some((part) => part.trim() === 'button:focus-visible'),
    )
    const inputFocus = findRule(
      rules,
      ':is(input:not([type="checkbox"], [type="radio"], [type="range"]), select, textarea):focus-visible',
    )
    expect(declarationsOf(buttonFocus as Rule)).toContainEqual({
      property: 'outline',
      value: 'var(--focus-outline)',
    })
    // The solid line at the element's edge is what keeps the ring at 3:1.
    expect(declarationsOf(buttonFocus as Rule)).toContainEqual({
      property: 'box-shadow',
      value: 'var(--focus-line)',
    })
    expect(declarationsOf(inputFocus)).toContainEqual({
      property: 'border-color',
      value: 'var(--agnes-input-border-focus)',
    })
    expect(declarationsOf(inputFocus)).toContainEqual({
      property: 'box-shadow',
      value: '0 0 0 3px var(--agnes-focus-ring-soft)',
    })
  })

  it('解析出了完整的规则集（防止解析退化导致的假通过）', () => {
    expect(rules.length).toBeGreaterThan(200)
    expect(lightTokens.size).toBeGreaterThan(60)
    expect(darkTokens.size).toBeGreaterThan(60)
  })

  it('所有内置主题的深浅正文对比度都不低于 4.5:1', () => {
    const failures: string[] = []
    for (const palette of PALETTES) {
      for (const [fg, bg] of [
        ...TEXT_PAIRS,
        ['--agnes-text-inverse', '--agnes-brand-primary'] as [string, string],
        ['--agnes-status-success-text', '--agnes-status-success-bg'] as [string, string],
        ['--agnes-status-info-text', '--agnes-status-info-bg'] as [string, string],
      ]) {
        for (const theme of ['light', 'dark'] as const) {
          const ratio = contrast(fg, bg, theme, 1, '--agnes-bg-popover', palette)
          if (ratio === null) {
            failures.push(`${palette}/${theme}: ${fg} on ${bg} —— token 解析失败（名字写错或链断了？）`)
            continue
          }
          if (ratio < 4.5) failures.push(`${palette}/${theme}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1`)
        }
      }
    }
    const timeRule = rules.find((rule) => rule.selector === '.run-status-time')
    expect(timeRule).toBeDefined()
    const opacity = Number(declarationsOf(timeRule as Rule).find((d) => d.property === 'opacity')?.value ?? 1)
    const terminalRule = rules.find((rule) => rule.selector === '.workbench-terminal-runtime')
    expect(terminalRule).toBeDefined()
    const terminalColor = declarationsOf(terminalRule as Rule)
      .find((d) => d.property === 'color')
      ?.value.match(/var\((--[^)]+)\)/)?.[1]
    expect(terminalColor).toBeDefined()
    for (const palette of PALETTES) {
      for (const theme of ['light', 'dark'] as const) {
        const ratio = contrast(
          '--agnes-status-warning-text',
          '--agnes-status-warning-bg',
          theme,
          opacity,
          '--agnes-bg-popover',
          palette,
        )
        expect(ratio, `${palette}/${theme} approval elapsed time`).toBeGreaterThanOrEqual(4.5)
        expect(
          contrast(terminalColor!, '--agnes-bg-fill', theme, 1, '--agnes-bg-subtle', palette),
          `${palette}/${theme} terminal runtime`,
        ).toBeGreaterThanOrEqual(4.5)
        // Tool trace badge text must stay >= 4.5:1 over both resting page and active/selected trace rows.
        expect(
          contrast(
            '--agnes-trace-badge-tool-text',
            '--agnes-trace-badge-tool-bg',
            theme,
            1,
            '--agnes-bg-page',
            palette,
          ),
          `${palette}/${theme} tool trace badge on page`,
        ).toBeGreaterThanOrEqual(4.5)
        const rowCurrent = resolveColor('--agnes-trace-row-current', theme, palette)
        const pageBg = resolveColor('--agnes-bg-page', theme, palette)
        const badgeBg = resolveColor('--agnes-trace-badge-tool-bg', theme, palette)
        const badgeFg = resolveColor('--agnes-trace-badge-tool-text', theme, palette)
        if (!rowCurrent || !pageBg || !badgeBg || !badgeFg) {
          throw new Error(`${palette}/${theme} tool trace badge tokens missing`)
        }
        const rowSurface = compositeOver(rowCurrent, pageBg)
        const activeBadgeBg = compositeOver(badgeBg, { rgb: rowSurface, alpha: 1 })
        const activeRatio =
          (Math.max(luminance(badgeFg.rgb), luminance(activeBadgeBg)) + 0.05) /
          (Math.min(luminance(badgeFg.rgb), luminance(activeBadgeBg)) + 0.05)
        expect(activeRatio, `${palette}/${theme} tool trace badge on active row`).toBeGreaterThanOrEqual(4.5)
      }
    }
    expect(failures.join('\n')).toBe('')
  })

  it('所有内置主题控件文本满足 4.5:1 AA、焦点与选择指示满足 3:1、且可交互态与禁用态表面层次分明', () => {
    const focusPairs: Array<[string, string]> = [
      ['--agnes-brand-focus-ring', '--agnes-bg-surface'],
      ['--agnes-brand-focus-ring', '--agnes-bg-page'],
      ['--agnes-brand-mark-content', '--agnes-brand-mark'],
      ['--agnes-input-border-focus', '--agnes-input-surface'],
      ['--agnes-input-border-focus', '--agnes-input-surface-focus'],
      ['--agnes-switch-checked-knob', '--agnes-switch-checked-bg'],
      ['--agnes-switch-checked-bg', '--agnes-bg-surface'],
      // The borderless off state uses the specified gray and white fills, asserted below.
      ['--agnes-brand-primary', '--agnes-bg-selected'],
      ['--agnes-menu-active-bg', '--agnes-bg-popover'],
    ]
    const controlTextPairs: Array<[string, string]> = [
      ['--agnes-text-primary', '--agnes-bg-control'],
      ['--agnes-text-primary', '--agnes-bg-control-hover'],
      ['--agnes-button-outline-content', '--agnes-bg-control'],
      ['--agnes-button-outline-content', '--agnes-bg-control-hover'],
      ['--agnes-text-primary', '--agnes-bg-selected'],
      ['--agnes-status-danger-text', '--agnes-status-danger-bg'],
      ['--agnes-text-emphasis', '--agnes-brand-emphasis-soft'],
      ['--agnes-input-content-strong', '--agnes-input-surface'],
      ['--agnes-input-content-strong', '--agnes-input-surface-focus'],
    ]
    for (const palette of PALETTES) {
      for (const theme of ['light', 'dark'] as const) {
        expect(resolveColor('--agnes-switch-checked-bg', theme, palette)?.rgb).toEqual([21, 128, 61])
        expect(resolveColor('--agnes-switch-track', theme, palette)?.rgb).toEqual([177, 177, 177])
        expect(resolveColor('--agnes-switch-knob', theme, palette)?.rgb).toEqual([255, 255, 255])
        expect(resolveColor('--agnes-switch-checked-knob', theme, palette)?.rgb).toEqual([255, 255, 255])
        for (const [fg, bg] of focusPairs) {
          const ratio = contrast(fg, bg, theme, 1, '--agnes-bg-popover', palette)
          expect(ratio, `${palette}/${theme}: ${fg} on ${bg}`).not.toBeNull()
          expect(
            ratio as number,
            `${palette}/${theme}: ${fg} on ${bg} = ${(ratio as number).toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(3)
        }
        for (const [fg, bg] of controlTextPairs) {
          const ratio = contrast(fg, bg, theme, 1, '--agnes-bg-popover', palette)
          expect(ratio, `${palette}/${theme}: ${fg} on ${bg}`).not.toBeNull()
          expect(
            ratio as number,
            `${palette}/${theme}: ${fg} on ${bg} = ${(ratio as number).toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5)
        }
        const enabledBg = resolveColor('--agnes-bg-control', theme, palette)
        const disabledBg = resolveColor('--agnes-bg-subtle', theme, palette)
        expect(enabledBg, `${palette}/${theme} --agnes-bg-control`).not.toBeNull()
        expect(disabledBg, `${palette}/${theme} --agnes-bg-subtle`).not.toBeNull()
        expect(enabledBg?.rgb).not.toEqual(disabledBg?.rgb)
      }
    }
  })

  it('占位符比真实值弱、但仍可辨认（区间门禁，不是正文门禁）', () => {
    for (const palette of PALETTES) {
      for (const theme of ['light', 'dark'] as const) {
        const placeholder = contrast(
          '--agnes-input-placeholder',
          '--agnes-input-surface',
          theme,
          1,
          '--agnes-bg-popover',
          palette,
        )
        const value = contrast(
          '--agnes-input-content-strong',
          '--agnes-input-surface',
          theme,
          1,
          '--agnes-bg-popover',
          palette,
        )
        expect(placeholder).not.toBeNull()
        expect(value).not.toBeNull()
        expect(placeholder as number).toBeGreaterThanOrEqual(PLACEHOLDER_FLOOR)
        expect(placeholder as number).toBeLessThan(value as number)
      }
    }
  })

  it('各套配色共用深浅主题各自的品牌标识色', () => {
    const lightBlue: Color = { rgb: [50, 72, 175], alpha: 1 }
    const darkBlue: Color = { rgb: [105, 131, 252], alpha: 1 }
    for (const palette of PALETTES) {
      for (const theme of ['light', 'dark'] as const) {
        const blue = theme === 'light' ? lightBlue : darkBlue
        expect(resolveColor('--agnes-palette-agnes-accent', theme, palette)).toEqual(blue)
        expect(resolveColor('--agnes-brand-mark', theme, palette)).toEqual(blue)
      }
    }
    expect(resolveColor('--agnes-brand-primary', 'light', 'agnes')).toEqual(lightBlue)
    for (const palette of ['graphite', 'agnes'] as const) {
      for (const role of ['brand-primary', 'brand-focus-ring', 'input-border-focus', 'menu-active-bg']) {
        expect(resolveColor(`--agnes-${role}`, 'dark', palette), `${palette}/${role}`).toEqual(darkBlue)
      }
    }
    expect(resolveColor('--agnes-button-primary-bg', 'dark', 'agnes')).toEqual(darkBlue)
  })

  it('keeps dark selected skill names readable in every palette', () => {
    const selectedName = rules.find(
      (rule) =>
        rule.selector === '.dark .skill-popup [role="option"][aria-selected="true"] .skill-option-name',
    )
    expect(selectedName).toBeDefined()
    const foreground = declarationsOf(selectedName!).find((rule) => rule.property === 'color')?.value
    const token = foreground?.match(/^var\((--[\w-]+)\)$/)?.[1]
    expect(token).toBeDefined()
    for (const palette of PALETTES) {
      expect(
        contrast(token!, '--agnes-brand-emphasis-soft', 'dark', 1, '--agnes-bg-popover', palette),
        palette,
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('Agnes 被选中的行保留可读的辅助文字', () => {
    for (const theme of ['light', 'dark'] as const) {
      expect(
        contrast('--agnes-text-tertiary', '--agnes-bg-selected', theme, 1, '--agnes-bg-page', 'agnes'),
        `agnes/${theme} selected row text`,
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('组件层没有裸色值（mask 停靠点是唯一豁免）且 web-ui tokens 无残留亮蓝', () => {
    const violations: string[] = []
    const exemptions: string[] = []
    const bareColor = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/
    for (const rule of rules) {
      if (tokenSources.has(rule.selector)) continue
      for (const { property, value } of declarationsOf(rule)) {
        if (!bareColor.test(value)) continue
        const where = `${rule.selector} @${rule.line} { ${property}: ${value} }`
        if (MASK_PROPERTIES.has(property)) exemptions.push(where)
        else violations.push(where)
      }
    }
    expect(violations.join('\n')).toBe('')
    // 豁免必须"正好是"已知的那两条，新增 mask 取巧会在这里变红。
    expect(exemptions).toHaveLength(2)
    for (const entry of exemptions) expect(entry).toContain('#000 50%')
    const uiTokens = readUiTokenLayer(resolve(packageDirectory, '../web-ui/src/tokens.css'))
    expect(uiTokens).not.toMatch(/#0071e3|#4b9bff/i)
  })

  it('最弱一档文字色只用在登记过的装饰性标签上', () => {
    const actual = rules
      .filter((rule) => rule.body.includes('var(--agnes-text-disabled)'))
      .map((rule) => rule.selector)
      .sort()
    expect(actual).toEqual([...TEXT_DISABLED_SELECTORS].sort())
  })

  it('每个语义 token 都有消费点（没有空转词汇）', () => {
    const referenced = new Set<string>()
    // The desktop preload forwards workbench colors to the isolated MHS document.
    const mhs = stripComments(
      readFileSync(resolve(packageDirectory, '../desktop/src/mhs-presentation.css'), 'utf8'),
    )
    const source = [...rules.map((rule) => rule.body), mhs].join('\n')
    for (const match of source.matchAll(/var\((--[a-z0-9-]+)/g)) {
      const name = match[1]
      if (name) referenced.add(name)
    }
    const idle = [...lightTokens.keys()]
      .filter(isThemedToken)
      .filter((name) => !referenced.has(name) && !RESERVED_TOKENS.has(name))
      .sort()
    expect(idle.join('\n')).toBe('')
  })

  it('组件规则引用的每个 token 都有定义（悬空的 var() 声明失效，background 会静默变全透明）', () => {
    const source = rules.map((rule) => rule.body).join('\n')
    const scopedTokens = checkScopedTokens()
    // Only base declarations supply the market controls. Touch overrides cannot replace them.
    for (const rule of rules) {
      if (rule.atContext || rule.selector !== '.plugins-page-panel[data-plugin-tab="market"]') continue
      for (const { property } of declarationsOf(rule)) {
        if (property.startsWith('--market-')) scopedTokens.add(property)
      }
    }
    for (const name of ['--market-header-inset', '--market-inset', '--market-icon']) {
      expect(source).toContain(name + ':')
      scopedTokens.add(name)
    }
    expect(lightTokens.has('--agnes-text-select-min-width')).toBe(true)
    expect(
      declarationsOf(findRule(rules, /^:is\(\s*\.agnes-ui-text-select\.ant-select-dropdown,/)),
    ).toContainEqual({ property: 'min-width', value: 'var(--agnes-text-select-min-width)' })
    const dangling = new Set<string>()
    for (const match of source.matchAll(/var\((--[a-z0-9-]+)/g)) {
      const name = match[1]
      // 带回退值的引用同样要求登记：token 缺失时回退会被静默吃掉，语义层形同虚设。
      if (name && !DYNAMIC_CUSTOM_PROPERTIES.has(name) && !lightTokens.has(name) && !scopedTokens.has(name))
        dangling.add(name)
    }
    expect([...dangling].sort().join('\n')).toBe('')
  })

  it('深浅两套的主题 token 及各内置主题的覆盖名字成对', () => {
    const light = [...lightTokens.keys()].filter(isThemedToken).sort()
    const dark = [...darkTokens.keys()].filter(isThemedToken).sort()
    expect(dark).toEqual(light)
    for (const name of PALETTE_OVERRIDES) {
      const pLight = [...paletteOverrides[name].light.keys()].sort()
      expect(pLight.length, `${name} light overrides`).toBeGreaterThan(0)
      const pDark = [...paletteOverrides[name].dark.keys()].sort()
      expect(pDark, `${name} light/dark override parity`).toEqual(pLight)
      for (const token of pLight) expect(lightTokens.has(token), `${name} unknown token ${token}`).toBe(true)
    }
  })

  it('组件规则不直接引用基础色层', () => {
    const violations = rules
      .filter((rule) => !tokenSources.has(rule.selector))
      .filter((rule) => rule.body.includes('var(--agnes-color-'))
      .map((rule) => `${rule.selector} @${rule.line}`)
    expect(violations.join('\n')).toBe('')
  })
})

it('keeps sidebar action menus neutral on hover/focus and reveals project actions on keyboard focus', () => {
  const css = readWebStyleSource(stylePath)
  const shared = readUiCss(resolve(packageDirectory, '../web-ui/src/refinement.css'))
  expect(shared).toMatch(
    /\.agh-menu-popup--neutral \.agh-menu-item:hover[^}]+background: var\(--agnes-bg-hover\)/,
  )
  expect(shared).toMatch(
    /\.agh-menu-popup--neutral \.agh-menu-item:focus-visible[^{]*\{[^}]+outline: 2px solid var\(--agnes-brand-focus-ring\)/,
  )
  const activeReset = parseRules(shared).find(
    (rule) => rule.selector.includes('ant-dropdown-menu-item-active') && /outline:\s*none/.test(rule.body),
  )
  expect(activeReset?.selector).toContain('.agh-menu-popup:not(.agh-menu-popup--neutral)')
  expect(css).toMatch(
    /\.workspace-heading-row:hover \.workspace-row-actions,[^}]+\.workspace-heading-row:has\(:focus-visible\) \.workspace-row-actions[^}]+opacity: 1/,
  )
  // Mobile Settings Back & push-crumb keyboard focus must use solid >= 3:1 palette focus ink, never soft alpha,
  // and suppress keyboard outline when focus moved via pointer/touch navigation.
  expect(css).toMatch(
    /\.settings-shell #settings-back:focus-visible:not\(\[data-pointer-focus="true"\]\)\s*\{[^}]*outline:\s*2px solid var\(--agnes-brand-focus-ring\)/,
  )
  expect(css).toMatch(
    /\.settings-shell #settings-back:focus:not\(:focus-visible\),\s*\.settings-shell #settings-back\[data-pointer-focus="true"\]:focus\s*\{[^}]*outline:\s*none/,
  )
  const componentsCss = readUiCss(resolve(packageDirectory, '../web-ui/src/components.css'))
  expect(componentsCss).toMatch(
    /\.agh-push-crumb:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--agnes-brand-focus-ring\)/,
  )
  // Settings dialog must always be labelled by its permanent localized Settings title, not the Models pane heading.
  const appShell = readFileSync(resolve(packageDirectory, 'src/app-shell.tsx'), 'utf8')
  expect(appShell).toMatch(/id="config"\s+aria-labelledby="settings-dialog-title"/)
})

it('puts every sidebar row on one inset and hangs project sessions on a guide line', () => {
  const declarationsFor = (selector: string) => {
    const rule = rules.find((candidate) =>
      candidate.selector.split(',').some((part) => part.trim() === selector),
    )
    if (!rule) throw new Error(`missing rule for ${selector}`)
    return declarationsOf(rule).map(({ property, value }) => `${property}: ${value}`)
  }
  // 置顶、项目内、临时会话与单列表的行同一套 30px 行高和 10px 内边距。
  expect(declarationsFor('.session')).toEqual(
    expect.arrayContaining(['height: 1.875rem', 'padding: 0 0.625rem']),
  )
  // 项目里的会话靠一条 1px 引导线挂在项目下面，而不是深缩进。
  expect(declarationsFor('.workspace-group.is-nested > .workspace-sessions')).toEqual(
    expect.arrayContaining(['margin-left: 1.0625rem', 'border-left: 1px solid var(--agnes-line-primary)']),
  )
  // 当前会话：选中底色，没有白卡片、描边或阴影。
  expect(declarationsFor('.session-conversations .session-row[data-active="true"]')).toEqual([
    'background: var(--agnes-action-soft-bg)',
    'box-shadow: none',
  ])
  // 分区标题使用普通侧栏文字字号和字重，三级灰区分分区与项目。
  expect(declarationsFor('.sidebar-section > .workspace-heading-row .workspace-heading')).toEqual(
    expect.arrayContaining([
      'font-size: var(--font-size-sm)',
      'font-weight: var(--font-weight-regular)',
      'color: var(--agnes-text-tertiary)',
    ]),
  )
  expect(lightTokens.get('--font-size-sm')).toBe('0.8125rem')
  const dockedSidebar = findRule(rules, /^body:is\(.*\[data-sidebar-layout="docked"\]/)
  expect(
    declarationsOf(
      findRule(
        parseRules(dockedSidebar.body),
        '& .sidebar .sidebar-section > .workspace-heading-row .workspace-heading',
      ),
    ),
  ).toContainEqual({ property: 'font-size', value: '0.8125rem' })
})

it('keeps the three sidebar sections apart in both list containers', () => {
  const css = readWebStyleSource(stylePath)
  // 标题本身是一条安静分隔，分区之间沿用约定的 20px 功能组间距；两种列表容器保持一致。
  expect(css).toMatch(/#sessions \{[^}]*gap: var\(--s20\);/)
  expect(css).toMatch(/\.sidebar-inventory:has\(> \.sidebar-section\) \{\s*gap: var\(--s20\);/)
})
