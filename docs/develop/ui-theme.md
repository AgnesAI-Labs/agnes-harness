# AGH theme

English | [简体中文](ui-theme.zh-CN.md)

The workbench, settings and standalone admin pages use Graphite by default. Light and dark modes share semantic colour roles. The logo and new conversation shimmer use Agnes blue.

[Documentation](../README.md) · [Skins](skins.md) · [UI author guide](ui-author-guide.md) · [Frontend](frontend.md)

## Where the values live

| Layer | File | Contents |
| --- | --- | --- |
| `tokens` | [`packages/web/public/styles/01-tokens.css`](../../packages/web/public/styles/01-tokens.css) | Base colours, semantic fallbacks and sizing scales. |
| `tokens` | [`packages/web-ui/src/tokens.css`](../../packages/web-ui/src/tokens.css) | Final light and dark values and the Ant Design and Ant Design X variable mappings. |
| `ui` | [`packages/web-ui/src/components.css`](../../packages/web-ui/src/components.css) | Shared component contracts (`.agh-*`). |

Components and plugins read semantic tokens only. The palette is the single place where colour values are written; stylesheet tests reject raw colours and palette references anywhere else.

## Hover and tooltips

- Use `--agnes-bg-hover` for neutral buttons, icon buttons, menu items, and actionable rows. It overlays the current surface with 12% slate in light mode and 8% white in dark mode. Follow the control radius and keep its layout stable. The attachment, permission, and model hover surfaces are 40px high with a 12px radius. Attachment is 40px square. Text buttons fit their content with 8px on each side. Use the focus ring for keyboard focus, `--agnes-bg-selected` for selection, and the corresponding semantic colors for primary and destructive actions.
- Use the shared `Tooltip` or `IconButton` for brief control hints. Tooltips use a dark surface, white text, an 8px radius, 8px vertical and 12px horizontal padding, and a matching arrow. Set text at 12px with a 20px line height and wrap long text within the viewport.
- Show a tooltip after 500ms of pointer hover or immediately on keyboard focus. Close it on pointer exit, blur, Escape, or when the trigger expands. Use `Popover` or `Menu` for overlays with choices or actions.

Voice, send, workspace, sidebar search, and sidebar collapse also use the 12px hover radius and the standard tooltip. Anchor hints to the visible buttons and flip placement when space is limited. A disabled send button can still explain its shortcut or state.

## Colour roles

These are runtime values for the default theme. For skin overrides use the [public token list](skins.md). For example, `--agnes-bg-canvas` is internal.

| Role | Token | Light | Dark |
| --- | --- | --- | --- |
| Page | `--agnes-bg-page` | `#FAFAFA` | `#191A19` |
| Conversation canvas | `--agnes-bg-canvas` | `#FAFAFA` | `#191A19` |
| Sidebar | `--agnes-bg-app-sidebar` | `#F0F0F0` | `#171817` |
| Subtle fill | `--agnes-bg-subtle` | `#F1F1F2` | `#1E201E` |
| Cards and dialogs | `--agnes-bg-surface` | `#FFFFFF` | `#232523` |
| Popovers | `--agnes-bg-popover` | `#FFFFFF` | `#272927` |
| Inputs | `--agnes-input-surface` | `#FFFFFF` | `#292C29` |
| User message bubble | `--agnes-bg-user-bubble` | `#E6E8F2` | `#2A2D2A` |
| Text | `--agnes-text-primary` | `#191C1D` | `#F2F3EE` |
| Secondary text | `--agnes-text-secondary` | `#596170` | `#B8BDB5` |
| Muted text | `--agnes-text-tertiary` | `#5E636E` | `#A1A79E` |
| Line | `--agnes-line-primary` | `#E2E3E9` | `#444842` |
| Accent | `--agnes-brand-primary` | `#3248AF` | `#6983FC` |
| Brand mark and wordmark | `--agnes-brand-mark` | `#3248AF` | `#6983FC` |
| Soft accent | `--agnes-brand-emphasis-soft` | `rgb(50 72 175 / 5%)` | `#252E49` |
| Success | `--agnes-status-success-solid` | `#446E52` | `#8EB390` |
| Warning | `--agnes-status-warning-solid` | `#9E6E2B` | `#CFA863` |
| Danger | `--agnes-status-danger-solid` | `#A84D44` | `#D48E84` |

Rules that keep the theme coherent:

- Startup clears the legacy `agnes-palette` preview preference. Light or dark mode, font size and skin remain independent.
- In light mode the canvas uses the page background. Cards and inputs are white. Reduced motion and forced colours disable the new conversation shimmer.
- Status has two strengths: `-text` for words (4.5:1 on the ground and on its own `-bg`) and `-solid` for dots and icons (3:1). In light mode the text shade is darker than the mark.
- Fields use `--agnes-input-surface` and `--agnes-input-border`. Check the contrast of text, boundaries and keyboard focus in each mode and skin. See the colour pairs in [`token-contrast.test.ts`](../../packages/web-ui/test/token-contrast.test.ts) and [`style-tokens.test.ts`](../../packages/web/test/style-tokens.test.ts).

## Type, shape and motion

| Scale | Tokens | Values |
| --- | --- | --- |
| Family | `--font-sans`, `--font-mono` | System stack: SF, Segoe UI, Inter where installed, PingFang SC and its platform peers for CJK. No web font. |
| Size | `--font-size-xs` … `--font-size-2xl`, `--font-size-caption`, `--font-size-title` | At the default root size, body text is 14px and group labels and row descriptions are 12.5px. Page titles use `--font-size-2xl` (24px) and `--font-weight-semibold`. |
| Reading | `--font-size-prose`, `--line-height-prose`, `--measure-prose` | 14px, 1.7, 72ch for conversation prose; code and tables use the full width. |
| Body line height | `--line-height-body` | 1.6, the floor for CJK body text. |
| Radius | `--radius-*` | See [Corner radius](ui-consistency.md#corner-radius) for roles, examples and acceptance checks. |
| Control size | `--control-height`, `--control-height-sm`, `--control-height-xs`, `--control-height-form`, `--control-height-touch`, `--menu-item-height`, `--row-min-height`, `--switch-width`, `--switch-height`, `--switch-knob` | Regular primary and secondary buttons are 36px tall. Compact controls and touch targets have their own sizes. At the default root size, switches measure 34 × 20px with a 16px knob. |
| Rhythm | `--space-section`, `--space-page-top`, `--hairline` | 28px between sections, 36px above a page title; dividers and control outlines are one device pixel on dense screens (0.5px at 2x), 1px elsewhere. |
| Icons | `--icon-stroke`, `--icon-stroke-strong` | 1.5 for every 16px line icon; 1.75 inside a primary button and on the selected navigation item or tab. |
| Elevation | `--elevation-0`, `--elevation-1`, `--elevation-2`, `--shadow-hairline`, `--shadow-control`, `--shadow-control-primary`, `--shadow-knob`, `--shadow-popover` | Popovers, dialogs, switch knobs and menus use component-specific shadows. Standard primary and secondary buttons are flat. |
| Motion | `--motion-fast`, `--motion-base`, `--motion-long`, `--motion-layer-exit`, `--ease-fluid-out`, `--ease-fluid-spring`, `--ease-fluid-in`, `--press-scale`, `--motion-breathe` | 120ms hover and press at 0.985 scale, 200ms for tabs, folds, and switches, 220ms to enter and 160ms to leave a layer. Reduced-motion users get immediate changes. The older `--motion-exit` ratio remains available to existing skins. |

Settings and admin pages share one template and one heading scale, whichever heading element a page uses: page title 24px, section 14px, row 13px, all semibold, with 13px body text. A page is a header (title, one line of description, page actions), optional tabs and a body that scrolls inside the dialog; header and body keep to one column (`--settings-column`, 760px) behind one gutter (`--settings-gutter`), so nothing reaches the dialog edge or its close button. A group of pages is named once above its tabs, and the pages under it show only their description and actions. Simple settings are divided rows inside one outlined group; an outlined card is for an object such as an account or a plugin. Dialog titles are 16px semibold. An empty state is a 24px mark, a 14px line that names the state and a 13px line that says what to do next.

Borders carry structure. A bordered card has no shadow; elevation belongs to layers that float above the page. Numbers that are compared (times, counts, costs, usage) use `font-variant-numeric: tabular-nums`. Motion is short and moves only `transform` and `opacity`: disclosures, tab changes, menus, dialogs and side panels settle on a slight spring, and exits are shorter and never bounce. A surface opened from the keyboard appears at once (motion is gated on the pointer input modality), a button press is a slight shrink and darken with no ripple or glow, and every animation stops under `prefers-reduced-motion`.

The browser's own surfaces follow the theme: `color-scheme` is set with the mode, the `theme-color` meta tag is written from the resolved ground colour, text selection uses a tint of the accent, the caret uses the accent, and long scroll regions show a thin thumb (`--agnes-scrollbar-thumb`).

## Refinement layer

[`packages/web-ui/src/refinement.css`](../../packages/web-ui/src/refinement.css) is one stylesheet that gives the shared controls native proportions on top of the theme. It changes no colour role: every declaration reads a token above, and the interface stays complete without it.

| Control | Shape |
| --- | --- |
| Page header (`PageHeader`, `.agh-page-title`, `.agh-page-description`) | 24px semibold title, one 13px line of description, page actions on the right. |
| Group label (`SettingsSection` heading, `.agh-group-label`) | 12.5px semibold, secondary grey, above the upper left of its group. |
| Button | Regular medium primary and secondary buttons have a 36px height, 12px corners, no border and no shadow. Icon and compact buttons use their own sizing. |
| Switch (`StateSwitch`, `LabeledSwitch`, `Switch`) | 34×20 track, 16px knob that settles on the spring. |
| Segmented control (`Segmented`) | A rounded-rectangle track with a raised block on the picked option; native radios, so arrow keys and form semantics hold. Use it for two to five short choices. |
| Popup button (`Select`, `SettingsSelect`, the settings picker) | A raised surface that ends in an accent block with up/down chevrons: it picks one of a set. A searchable or multiple `Select` stays a field. |
| Menus and option lists | Use the semantic menu colours. The hovered or keyboard-selected row uses `--agnes-menu-active-bg` and `--agnes-menu-active-text`. |

Mark the current item of your own navigation with `aria-current`, `role="tab"` plus `aria-selected="true"`, or `data-selected="true"`; its icon then takes the heavier line weight.

## How Ant Design is themed

Ant Design runs in `zeroRuntime` mode: its prebuilt stylesheet is loaded in the `vendor` layer and reads `--ant-*` variables. The bridge in `tokens.css` assigns each of those variables a semantic token, in the `ui` layer:

```css
:root,
:root .agnes-theme {
  --ant-color-primary: var(--agnes-brand-primary);
  --ant-color-bg-container: var(--agnes-bg-surface);
  --ant-border-radius: var(--radius-control);
}
```

There is no second colour source. `ConfigProvider` only supplies what CSS cannot: the CSP nonce, the locale, the popup container, the overlay z-index layers, and it turns the click ripple off. Do not pass colours through `ConfigProvider`'s `theme.token`; a skin or a mode switch would not reach them. A test checks that every global colour variable the Ant Design stylesheet reads is bridged.

## How Ant Design X is themed

The following example targets the in-repository frontend build. Ant Design X is available from `@agnes/web-ui/x` (`Bubble`, `Sender`, `Conversations`, `ThoughtChain`, `Think`, `Actions`, `Welcome`, `Prompts`, `Attachments`, `FileCard`, `Sources`, `Suggestion`). The library has no prebuilt stylesheet, so every use sits under `XProvider` from the same module:

```tsx
import { Bubble, XProvider } from '@agnes/web-ui/x'

<XProvider>
  <Bubble content={text} />
</XProvider>
```

`XProvider` lets that subtree generate its styles at runtime. The styles carry the document's CSP nonce, are placed in the `vendor` layer, and declare their variables under the same `agnes-theme` key the bridge targets. X therefore takes its colours, radii, fonts and shadows from the same semantic tokens as Ant Design, in both modes. The bridge also maps the colour variables X computes for its own components (for example `--ant-sender-*` and `--ant-thought-chain-*`); a test renders the components and fails when a new one is left on a library default.

Only `packages/web-ui` imports `antd` or `@ant-design/x` directly. External client plugins should use the host-provided `@agnes/web-ui`. The [client platform imports](../../packages/protocol/src/client-platform-imports.ts) do not include `@agnes/web-ui/x`.

## Shared small touches

These display primitives are exported from `@agnes/web-ui`:

| Primitive | Use |
| --- | --- |
| `Disclosure` | The one collapsible section: a button that names the section and the region it shows. Pass the always-visible row as `summary`; use `open` with `onOpenChange` to control it, or `defaultOpen` to let the reader's choice stand. The root carries `data-open="true|false"` for styling, and `dismissible` closes a floating panel on Escape or a click outside. A controller that must reveal a field before focusing it calls `setDisclosureOpen(element, true)`. Write this instead of a `<details>` element. |
| `Kbd`, `shortcutLabel` | A quiet keyboard hint beside an action. `shortcutLabel(['mod', 'N'])` gives `⌘N` on Apple keyboards and `Ctrl+N` elsewhere. |
| `StatusDot` | A 6px state mark with `tone` and `running`; a running dot breathes, and stays still under reduced motion. Pass `label` when no adjacent text names the state. |
| `CompletionCheck` | The light check a finished turn or step leaves behind, with an optional duration. |
| `CopyButton` | A copy action whose icon becomes a check after a successful copy, then returns. Failures are reported to the caller through `onCopied(false)`. |

## How a skin overrides the theme

A skin changes the same semantic tokens, so its colours reach Agnes components, Ant Design and Ant Design X together:

```json
{
  "tokens": {
    "--agnes-brand-primary": { "light": "#0f766e", "dark": "#5eead4" },
    "--agnes-bg-user-bubble": { "light": "#e6f2ef", "dark": "#1d3531" }
  }
}
```

Token overrides are applied inline and outrank the built-in values in both modes. For anything tokens cannot express, the skin's stylesheet is adopted in the `skin` layer, after `tokens, base, vendor, ui, app`, so ordinary declarations on `data-agnes-region` hooks win without `!important`. Do not target `.ant-*` classes or redefine `--ant-*` variables; override the semantic token the bridge reads. The token list, limits and region hooks are in the [skin authoring guide](skins.md).
