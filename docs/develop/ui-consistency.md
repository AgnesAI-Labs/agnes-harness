# Web UI consistency

English | [简体中文](ui-consistency.zh-CN.md)

[Documentation](../README.md) · [Frontend](frontend.md) · [Skins](skins.md) · [UI coverage](ui-coverage.md)

This is a presentation contract for the existing Web interface. It reuses `@agnes/web-ui`, its public exports and the existing theme. It keeps backend decisions, form values and permissions with their owning modules. See [UI coverage](ui-coverage.md) for current surfaces and verification boundaries, and the [source map](source-map.md) for owners.

The workbench layout belongs to `AppShell`. Its controller snapshots and replaceable slot surfaces share one React root and one antd `ConfigProvider`. Use `mountRegion` / `renderRegion` / `unmountRegion` for a controller-owned host: these render application portals, and never create another root. Render translated text in components; locale changes must preserve draft values, focus and controller-bound node IDs. Overlays share the shell container; popups opened from native dialogs stay within their dialog's top layer.

`createExternalStore` keeps controller ownership and defaults to synchronous notifications for controlled inputs. Components use `useStoreSelector` with optional equality. Non-input controller surfaces may opt into `notify: 'animation-frame'`; repeated writes publish at most once per frame, while `flush()` supplies a synchronous boundary for commands and tests. Workbench controller refreshes use frame batching with a synchronous initial mount. Region membership and each region's content use separate stores. Conversation streaming remains in the conversation projection store, outside these shell stores.

Every controller region has a `RegionErrorBoundary`, including separate workbench right/bottom portal boundaries; failures show a translated retry inside that region and enter the redacted browser diagnostic log. Existing plugin boundaries inside `SlotOutlet` continue to own plugin failures. The `--agh-z-*` baselines are dropdown 1000, drawer 1100, modal 1200, tooltip 1300 and notification 1400. `getOverlayContainer` supplies the shared shell outlet and modal-local popup scopes; custom/Radix portals should use the same exported policy so nested menus remain within the active focus trap.

See the [sidebar action menu UI specification](sidebar-action-menu-ui.md) for project, session, and view menus.

## Corner radius

All values are CSS pixels. Apply the radius by component role across Desktop and Web, including components without individual design annotations.

| Radius | Component role | Examples and tokens |
| --- | --- | --- |
| **24px** | Large dialog frames and the conversation composer | Settings dialog (`--radius-modal`), composer input and its surrounding workspace frame (`--radius-composer`) |
| **12px** | Settings group containers, action buttons, icon tiles and segmented controls | Model accounts, new-conversation defaults and specialized models (`--radius-card`), Install or create and Send (`--radius-control`), plugin and model icons (`--radius-tile`), Local / Cloud track and selection (`--radius-segmented`) |
| **8px** | Sidebar navigation and settings menu rows | New conversation and Plugins in the sidebar (`--radius-sm`), settings navigation, drill rows and provider choices (`--radius-menu-item`) |

Apply each radius to the visible surface and match its hover and selected backgrounds. A settings group's 12px outline surrounds independently interactive 8px menu rows. The composer input and its surrounding frame each use 24px. The segmented track and selection each use 12px.

Check computed styles on the new-conversation screen, the installed plugins page and Models & accounts. Include the selected state, hover state and desktop and narrow layouts where the control is visible. Anchored popovers, badges and switches follow their own component rules.

## Spacing hierarchy

Use the spacing scale **28, 24, 20, 16, 12, 8, 4, 2px** for page hierarchy. The first-level step is **28px** (`--s28`): it separates independent functional blocks. In the plugin marketplace, use it between the page header and tabs/filter area, and before the card grid. Keep component-internal spacing at its appropriate smaller step; do not apply 28px to every card gap or control. Explicit geometry such as the 60px page inset and 44px welcome-to-composer gap keeps its own contract.

The second-level step is **20px** (`--s20`): use it between sidebar functional groups, for their vertical edge clearance, and between text paragraphs. The sidebar uses it around the brand/navigation boundary, backend switch, session sections and footer; rows within a group retain their smaller spacing. Conversation and plugin-description Markdown use 20px paragraph spacing.

The third-level step is **16px** (`--s16`): use it for peer-component arrangement and container insets. Expanded sidebar horizontal gutters, composer draft/attachment horizontal insets, left footer insets and peer toolbar gaps use this step. Align the draft hint with the text inset. The narrow toolbar retains its compact spacing to keep controls reachable.

The fourth-level step is **12px** (`--s12`): use it between elements within a component and for control-edge insets. Sidebar navigation/search/new-conversation controls and footer controls use 12px horizontal padding and internal gaps; the brand row uses a 12px gap. The workspace metadata row below the composer has 12px top and bottom clearance. Keep these component-internal spaces distinct from the 16px container gutters and peer-toolbar gaps.

The remaining fine-spacing levels use existing tokens:

| Level | Step | Use |
| --- | --- | --- |
| Fifth | 8px (`--s8`) | Icons, text, status labels and auxiliary controls within a semantic group |
| Sixth | 4px (`--s4`) | Tightly related micro-elements and fine inset clearance |
| Seventh | 2px (`--s2`) | Adjacent navigation items and nested-control inner padding |

Workspace/permission/agent chips and usage indicators use 8px internal gaps, as do model labels and workspace folder labels. The composer action edge has 8px right/bottom clearance; its text and left toolbar inset remain 16px. Metadata subgroups and footer top padding use 4px. Home navigation items and the backend segmented control use 2px gaps; the segment track also has 2px padding. Compact mobile controls retain their existing fit rules. The desktop send button is 40 × 40px. Context usage uses the shared tooltip above its trigger and the composer picker surface for the expanded panel.

Conversation pages use the 28px first-level step at the transcript top and bottom, between message-list rows, and between a user bubble and the assistant identity. The 28px user-copy toolbar occupies that separation rather than adding to it. Empty loose-node rows do not consume a list gap. When the session metadata row is absent, the populated conversation composer keeps at least 28px clearance from the workspace bottom, increased for the safe-area inset when needed. New-conversation centring and its 44px welcome gap retain their own geometry. In a populated conversation, the light composer has a single 1px border and no outer frame. Resting voice controls use the secondary icon color on a transparent background, and the disabled send arrow uses the muted icon color.

User message bubbles use 12px corners, with 8px vertical and 12px horizontal padding.

Within an assistant reply, leave 20px from the identity row to the body and 20px from the body to the action/metadata footer. The final Markdown block has no trailing bottom margin: the footer owns that terminal gap, while paragraphs within the reply retain their 20px spacing.

Marketplace gallery cards use **16px padding on all four sides** and **16px horizontal/vertical grid gaps** (`--s16`). This applies to both native and community gallery cards through the shared card class. Keep the 28px separation between independent page sections distinct from card-grid spacing.

Plugin and Agent page search fields use a pill shape with a trailing 16px search icon inset 12px from the edge. Reserve 40px at the input’s trailing side (12px inset, 16px icon and 12px separation), with 12px leading padding, so query text and native clear controls cannot overlap the icon. Scope this presentation to plugin-page toolbars and the Agents page search; shared search-field semantics and responsive wrapping stay intact.

In marketplace card footers, capability and version labels use 12px text. A localized colon follows the capability label when present. Capability metadata and the version control use 4px spacing, and the version text and disclosure arrow also use 4px. The version control has no extra horizontal padding that would enlarge the metadata gap. Adjacent sidebar home-navigation items retain the 2px gap.

Dialog spacing is a shared component contract. `@agnes/web-ui` defines `--agh-dialog-inset` (20px by default), used by shared Dialog content/close controls and by the native settings shell through `--settings-gutter`. Settings navigation uses 16px horizontal item padding with 2px gaps; shared settings rows and values use 8px icon/text/chevron gaps. Other consumers of these shared components inherit the spacing. Preserve each dialog’s supported size and responsive presentation; the layered settings frame remains 700 × 560px.

## Composer workspace and permission pickers

The model, permission and workspace triggers use the shared 16px down chevron. The workspace chip uses the 16px Agnes Code folder icon. Center both icons vertically with the label. Opening the picker highlights the chip while its dimensions and chevron stay fixed.

The workspace picker is nonmodal and aligns above the start of the trigger with viewport collision handling. Use a 242px outer width capped by the viewport, a 9px inset, a 16px surface radius and semantic border, surface and shadow tokens. Keep the search field 32px high and menu rows 40px high, with 4px row gaps. Let the list fit the visible results and scroll internally once it reaches its maximum height. Project actions belong below the list. Show the current choice with the shared brand check.

Open the pickers without scale or spring motion. Focus workspace search without scrolling the page, preserve the trigger geometry and return focus to the trigger on Escape. Check pointer and keyboard opening at desktop and narrow widths.

The composer permission menu uses the same surface. Apply `.composer-picker-popover` to an anchored picker to reuse its border, 16px round corners, and single shadow. Align the permission menu above the leading edge of its trigger with a 4px gap. Keep the rows compact and place the description tooltip to the right, with viewport collision handling. Expose the same description to assistive technology.

The composer’s reference layout and category controls use `Segmented`. The reference and skill menus use 16px icons and the existing small type scale for titles and descriptions.

## Desktop workspace geometry

**macOS desktop chrome.** The main window opens at 1280×880 with a minimum size of 900×600. The local workbench surface starts at the window’s top edge for new conversations, history and every sidebar page. Mount new pages in the shared workbench and let the shell reserve space for the caption above page controls. Avoid route-specific top offsets.

With the sidebar expanded, use the original AGH window-button origin of `(18, 24)` and align Back, Forward, Search and Collapse on the shared 31px centerline. Search and Collapse use 28px targets, a 4px gap and a 16px trailing inset. Keep the existing buttons and tooltip anchors clickable inside the caption and leave the area above the workbench draggable.

With the sidebar closed in the local macOS workbench, hide the sidebar and caption history buttons. Let the workbench fill the window width and place the sidebar toggle beside the native window buttons on the same centerline. The toggle uses the same icon as the Collapse button. All platforms use a drawer at 900px and below. Above 900px, collapsing the sidebar releases its full width. The sidebar and workbench edge slide together over 180ms using the original AGH easing. Reduced-motion mode and divider dragging apply the layout directly.

Use the shell’s single 2px page-read progress bar. It spans the window at `y = 0` when the local workbench reaches the top edge. Desktop caption overlays place it below the caption when the workbench starts below it. New pages can register page-level reads through the shared resource layer and reuse the shell indicator.

The expanded global navigation defaults to 288px. Drag the sidebar divider on macOS to set a width between 288px and 420px. Drag left past half the starting width to collapse the sidebar. Arrow keys resize by 8px and Home and End select the bounds. The first layout uses the locally saved width, clamped to the supported range, or 288px when no saved width is available. The right workspace takes the remaining width. New conversations centre the welcome block and composer together in that workspace, with 44px between the welcome content and input card. The composer and message content share a 776px maximum (`--chat-content-width: 776px`); `--composer-card-max-width` aliases it. Apply gutters outside the capped message column so padding does not subtract from its usable width. Narrow windows shrink these columns to the available space.

The built-in welcome lockup centers a 26px mark beside the 28px wordmark with a 12px gap. It plays one sweep on load and replays on pointer entry. The composer outline loops until three seconds after the draft first contains text, then returns to a solid border. Clearing the draft restarts the loop. Both effects respect reduced-motion preferences.

The conversation top navigation is 56px high. Titled sidebar pages put the top of their page header 60px below the content surface. The local macOS shell counts its reserved caption area toward those 60px. The plugin marketplace uses a centred 776px content column; its heading, tabs/filter row and card grid share the same left and right boundaries. Full-bleed pages such as MHS use their own viewport geometry.

Layered settings, complex configuration and composed interactions use a 700 × 560px dialog frame. The settings hub (`#config`) centres this frame in the viewport, caps it to the viewport minus 48px in each dimension, and scrolls its content internally. Narrow navigation keeps its existing adaptive layout; it must not override the frame with full-screen dimensions. Simple confirmations retain their existing Dialog sizes.

All workspace content columns share the **776 CSS px** cap: composer and session metadata, welcome content, transcript, home/plugin pages, administrative content and settings lists. Use `--chat-content-width: 776px`; width aliases must not introduce larger limits. Keep a separate `max-width` on composer/metadata/welcome surfaces so responsive `width: calc(...)` overrides cannot remove the cap. Narrow layouts shrink within the available workspace; increasing the root font size does not enlarge this pixel-based cap.

## Page and panel structure

Use `SettingsPage` for an administrative page: one header with the localized title, a short description and page-level actions; a body of `SettingsCard` or flat `SettingsList` / `SettingsRow` sections; then the affected form's footer actions in `SettingsToolbar`. `SettingsPage` already owns the header and body stack; `headingId` and `bodyClassName` preserve existing title IDs and scroll bodies; compose the footer inside the form, rather than introducing another page framework. The settings hub owns the page header: its child panels must not repeat the same title.

Embedded and standalone plugin/resource pages use the same header, body, rows and actions. Keep their existing routes and navigation. The conversation shell retains its sidebar, composer and docks. Workbench panels reuse the same heading/action rhythm and `SettingsState`; conversation cards use `ConversationCardLayout`, with the state and title appropriate to the card. A dock's tab title can supply the panel title; avoid a duplicate heading.

Page actions belong beside the title; row actions belong beside the row; save/cancel actions belong after the fields. At narrow widths, actions wrap in source order and fields become one column. At 390 px, content must remain reachable without horizontal page scrolling. Only code, terminal output, diffs and genuine wide tables may scroll within a labeled region.

The built-in sidebar renders workspace headings, session buttons and action menus in one React tree. Its host `renderNavigation` adapter returns a React node; it does not populate a DOM mount point. Controller updates enter through `useSyncExternalStore`. Workspace selection and renaming use `Dialog`, retaining selector IDs, pending-state dismissal vetoes and focus return. Presentational native dialog hosts preserve skin hooks and the `open` selector while the shared component owns the modal behavior.

## Controls and forms

Marketplace community details are a scoped exception to in-place detail navigation: one shared `Drawer` presents read-only repository information, full tags and source links while preserving the unified gallery. Closing restores focus to the triggering card. Native plugin checks use the existing review page; an explicit community Skill check closes the drawer and opens one shared `Dialog` for background check progress, content confirmation and installation result. These are scoped product exceptions; they do not authorize overlays elsewhere. No cache or synchronization implementation details appear in the marketplace.

| Need | Public web-ui component | Contract to retain |
| --- | --- | --- |
| Text, search, URL, password, numeric input | `SettingsInput` | `type`, ID, ref, autocomplete, limits, validation and change handler |
| Multiline text, Markdown and command drafts | `SettingsTextArea` | Selection, IME, keyboard shortcuts, ref and draft ownership; `presentation="plain"` retains specialized terminal surfaces. The composer draft uses `Sender` from `@agnes/web-ui/x` |
| Plain-text single choice | `TextSelect` or `SettingsPickerSelect` with the DOM bridge | Shared text menu, keyboard selection and an accessible label. The bridge preserves native form values and events. |
| Native form/controller backing field | `SettingsSelect` / `SettingsOptionSelect` | Value, option, submission and event contract for a controller that owns the visible trigger. |
| Searchable or rich picker | `Select`; `createSelectPicker` for its supported DOM bridge | Accessible name, keyboard selection, caller-owned state and popup lifecycle |
| Boolean setting | `Switch` or `StateSwitch` | Controlled checked/disabled state; `StateSwitch` retains row propagation semantics |
| Labeled compact checkbox | `SettingsCheckbox` | Checked state, name/value, accessible label and form semantics |
| Choice group | `SettingsChoice` | Preserve radio semantics, arrow-key behavior and existing name/value selectors |
| Action | `Button`; `createSettingsButton` for controller-owned DOM actions | `htmlType`, disabled/loading state, accessible name and existing handler |
| Related views | `Tabs` | Current IDs, focus behavior, `aria-controls` and selected state |
| Overlay / anchored picker | `Dialog` / `Popover` | Escape, focus return, layering and cleanup |
| Field | `Field`; `SchemaConfigForm` / `PluginSchemaFields` for declared schemas | Label, hint, error and authoritative caller-owned data |

Switch tracks share green (`#15803D`) when on and muted gray (`#B1B1B1`) when off. The thumb is white in both states. The resting switch has no track or thumb outline. Use the shared switch tokens for all implementations.

Horizontal page tabs use 54px height, 40px minimum width, 16px padding and an 8px gap on desktop. Text is 14px regular, with medium brand text and a 1px full-width underline on the selected tab. Narrow layouts keep the tab strip scrollable.

Segmented selectors use a neutral track and a filled selection thumb, both with 12px corners and a 2px inset, with 13px regular labels and 13px medium selected labels at desktop size. The selected option keeps the same colors on hover. Inline selectors fit their options, and full-width selectors distribute the available space.

Dropdowns and filters use a neutral 1px border at rest. Hover, keyboard focus, and expanded states use a solid 1px brand border without a halo. An applied filter retains the brand border, text, and chevron. Focused text and search fields use the same solid 1px brand border.

Native elements **inside web-ui** are legitimate component implementation: the current settings wrappers intentionally preserve native form semantics. Consumers must use the exports; a CSS class on a raw input is not a component migration. Do not force native-select controllers to use an antd value/event contract as a styling-only change. External UI dependencies remain confined to web-ui.

Put a visible label above the control, followed by help text and any field error. Preserve `htmlFor`/ID, `aria-describedby`, `aria-invalid`, required/disabled state and stable test IDs. A placeholder does not replace a label. Keep schema limits, revision checks and credential references unchanged. Do not nest an independent label/interactive action inside `Field`'s label. Read-only text uses ordinary copy or `SettingsCode`, rather than a disabled editable control.

## Lists, states and status

Reuse `PluginList`, `ResourceListContent`, `SettingsList` and `SettingsRow`. Rows have a title, secondary metadata and an action group. Keep semantic tables with caption and scoped headers, and contain overflow within the table region. Technical details use `SettingsDetails`; avoid nested full cards for each property.

Use `SettingsState` with explicit `loading`, `empty`, `error` or `success` tone. Loading keeps context and uses `aria-busy`; empty explains what is absent and provides an existing useful action when available; error gives a localized failure and an existing retry action; success confirms the operation. Preserve a draft on failure. A paragraph with `role="alert"` alone does not receive the error visual style. Conversation cards use the equivalent `ConversationCardLayout` state. Keep complex existing resource empty-state guidance when wrapping it in the shared presentation.

Use `Tag tone="warn|bad|info"` for actionable exceptions, at most one per row/card. Normal enabled/connected/running states do not need badges; descriptive information uses `MetaText`. Existing `Badge` / `StateLights` retain their public tones. Status color always accompanies localized text. Read `--agnes-status-success-*`, `--agnes-status-warning-*`, `--agnes-status-danger-*`, `--agnes-status-info-text` and neutral text tokens; do not invent page-specific colors or map a failed read to success.

## Dialogs and icons

Use a localized title, optional description, scrollable body, field/operation feedback, then one footer action group. Put cancel before the primary action; destructive actions retain their explicit confirmation. Existing native `<dialog>` hosts may remain: shared content can render inside them while their controller keeps `showModal()`, Escape, focus return and public skin hooks. Do not nest a second modal inside such a host. The initial setup guide keeps its existing backdrop and progress layout.

Use the existing `.icon` SVG presentation and the `SettingsIcon` component for settings navigation. Decorative icons are `aria-hidden`; icon-only buttons have localized accessible names. Do not replace icons with emoji or expose raw identifiers as operation labels.

## Scale and themes

The authority is `packages/web/public/styles/01-tokens.css`; `packages/web-ui/src/tokens.css` bridges semantic roles to static antd variables. Use these existing scales, rather than duplicating literal values:

| Purpose | Existing tokens |
| --- | --- |
| Spacing | `--s2`, `--s4`, `--s8`, `--s10`, `--s12`, `--s16`, `--s20`, `--s24`, `--s32`, `--s48` |
| Type | `--font-sans`, `--font-mono`, `--font-size-xs` (12), `--font-size-sm` (13), `--font-size-body` (14), `--font-size-md` (16), `--font-size-lg` (18), `--font-size-xl` (20), `--font-size-2xl` (24 px at default scale) |
| Line height | `--line-xs`, `--line-sm`, `--line-md`, `--line-lg` |
| Controls | `--control-height` (28px compact), `--control-height-form` (32px for desktop text, search and form select fields), `--control-height-touch` (44px touch target) |
| Surface geometry | `--radius-*`, `--shadow-*`, `--admin-content-width`, `--dialog-max-height` |

New code uses `--s4/8/12/16/24/32/48`, `--radius-control/card/surface/pill`, `--elevation-0/1/2`, three shared font weights and `--motion-fast/base/ease`; old scales remain aliases for existing callers. Prefer 8–12 px within a field/row, 16–24 px between sections, and 24–32 px for page insets, through the corresponding tokens. Reuse shared component spacing before adding CSS. Do not round specialized trace/diff geometry into this scale if that changes its behavior.

Consume semantic `--agnes-*` colors. `.dark` supplies theme overrides and `color-scheme`; do not add a second theme switch or runtime ConfigProvider palette. Use `--agnes-input-surface` for editable fields and preserve focused, hovered, disabled and validation states. Any newly needed semantic color must have both light and dark values and follow the existing public skin-token generation contract. Keep `data-agnes-region` hooks and their surface specificity. Honor reduced motion and retain keyboard focus indicators.

All host-provided labels, help, empty states and errors have en and zh-CN entries. Format dates/numbers with the active locale; plugin/model identifiers, user content and protocol values remain literal.

### Desktop typography

Use `--font-sans` for interface copy. macOS uses San Francisco for English and PingFang SC for Simplified Chinese. Windows uses Segoe UI and Microsoft YaHei respectively. Use locally available system fallbacks and keep UI fonts free of bundled or downloaded custom families. Code and technical identifiers can use the system monospace stack `--font-mono`.

| Size | Weight | Role |
| --- | --- | --- |
| 28px | Medium (500) | New conversation greeting |
| 20px (`--font-size-xl`) | Semibold (600) | Main page heading |
| 14px (`--font-size-body`) | Medium (500) | Card title, selected category tab, selected settings menu item, user name |
| 14px (`--font-size-body`) | Regular (400) | Conversation body and input text, default category tab and settings menu item |
| 13px (`--font-size-sm`) | Medium (500) | Selected sidebar item, project name, selected environment tab |
| 13px (`--font-size-sm`) | Regular (400) | Default sidebar item, section heading, conversation history title, button label, filter, form text, settings item name |
| 12px (`--font-size-xs`) | Regular (400) | Card description, helper copy, status badge, version information, conversation timestamp, composer auxiliary control |
| 10px | Regular (400) | Account plan indicator and smallest badges |

Use this table for desktop UI implementation and review. Choose shared components and typography tokens by text role. Preserve layout spacing and line height when aligning text styles.
Content pages rendered by the shared home page frame use the same main heading style. Agent and plugin marketplace cards share title and description typography. The Agents page uses 16px card padding and spacing, 24px card corners, and semantic theme colors. The General Assistant groups its title and description with a 4px gap. Its running-mode selector uses the shared 32px desktop form height and 13px regular text.

The RSI page uses 24px between settings groups. Group headings and setting labels use 13px regular text. Row descriptions use 12px text with a 4px gap below the label.

## Documented native exceptions and acceptance

The composer uses `SettingsInput` for its hidden browser file chooser (`attachment-file-input`), retaining its native upload and accessibility contract. Approval, queue, turn and tool actions use `Button`. The turn-action clipboard fallback uses the shared control factory and removes its temporary textarea in `finally`. Native controls inside shared primitives remain implementation details.

Static HTML/template shells must not retain duplicate editable controls after migration. Fixed forms declare `template[data-agnes-control]`; web-ui's `materializeSettingsControls` creates shared token-styled native equivalents before controller binding, preserving IDs, options, validation and host node ownership. Remove obsolete fallback form markup or move it into shared React content, preserving DOM IDs, selectors, public hooks and controller lifetimes. Hidden duplicates are not accepted exceptions.

Review each inventory surface in en and zh-CN, light and dark, at desktop and 390 px, including overflow, keyboard focus and each relevant state. Capture evidence using the repository's existing screenshot harness with one browser page at a time. Record the source revision, theme, locale, viewport and any missing baseline explicitly. Screenshot capture is evidence, not a claim that behavior tests passed.

## Shared presentation primitives

`@agnes/web-ui` owns `Button`, `IconButton`, `Icon`, `Tag`, `MetaText`, `Count`,
`Menu`, `Tooltip`, `Toast`, `EmptyState`, `Banner`, `ListRow`, `Drawer`, `Skeleton`, `Field`,
`SettingsPageHeader` and `SettingsSaveBar`. Existing props and hooks remain supported.

`ListRow` supports `variant="file"` for compact file cards; it reuses the existing deliverable skin hooks and tokens. Keep previews outside the row so actions remain independent.
`Button` additionally accepts `appearance="primary|secondary|ghost|danger|link"`;
`dangerFilled` is reserved for destructive confirmations. Use `disabledReason` to
explain unavailable actions. Icon actions require a label and shared tooltip.
Filled settings buttons size to their content with a 40px minimum width and an 8px gap. Compact buttons are 26px high with an 8px radius and 4px × 12px padding. Regular buttons are 36px high with a 12px radius and 8px × 16px padding.
Menus contain actions (`role="menu"`); value pickers use `role="listbox"`. Native `positionSubmenu`
prefers the right/left side and falls back above/below the parent when neither side fits.
Plain-text command menus such as Install or create, Add external tools, and New skill use the same surface and row sizing as `TextSelect`.
They use `Menu` with neutral tone and the `agnes-ui-text-menu` popup class. Their rows show hover and keyboard focus.
`Toast` accepts `tone="success|info|error"` (default `success`). Use `info` for navigation
notices and `error` for failed operations. Its `duration` remains milliseconds.

Settings pages compose heading → notice → toolbar → content → dirty save bar.
Use `SettingsPage variant="form|list"` (720/776px maximum), and toolbar `search`,
`filters`, `controls` slots. The caller owns dirty/busy state and all persistence.
Fields connect their help/error to controls; an error replaces help. `Drawer` is
480px on desktop and full screen at ≤767px; close other modals before opening.
`Dialog size="sm|md|lg"` uses 420/560/720px and a narrow bottom sheet.
Native hosts use `bindDialogSheets(document)`: dragging requests native cancellation,
so pending-state vetoes and focus restoration stay with the host. Release the returned
binding on pagehide. Closed/removed dialogs release their listeners; locale changes
update the handle's accessible name.

During page migration the app retains its existing narrow 32px minimum for legacy
compact controls. The expanded hit area is 44px at ≤767px; new `IconButton` keeps
28px visuals. Do not lower the existing narrow acceptance threshold.

The stable public CSS API is `@agnes/web-ui/components.css`: `.agh-btn` with
`--primary|secondary|ghost|danger|link`, `--sm|md`, `--icon`, `--danger-filled`,
plus `.agh-tag` (`data-tone="warn|bad|info"`), `.agh-meta`, `.agh-count`,
`.agh-banner`, `.agh-empty-state`, `.agh-list-row` and `.agh-field`.
The Web theme bridge includes these rules. Static buttons can use the same classes.
`.primary-button`, `.secondary-button` and `.icon-button` are internal aliases;
new business code must use the public components/contracts and semantic colors.
The internal `--agnes-ui-input-font-size` role keeps explicit picker, archive and
terminal input variants at the desktop scale and at least 16px on phones, even
when the user selects a small font scale.
The presentation guard permits only the recorded legacy baseline until those pages
migrate. Do not add new allowances for page styling.

## Navigation, loading and keyboard

The [UI author guide](ui-author-guide.md) describes public registrations and classes. Settings has six everyday groups (General, Models & accounts, Run configuration, Permissions & credentials, Cloud connection and Interface & apps). Advanced & diagnostics stays visible. Other plugin groups appear under Extensions. Workbench panels include Files, Changes and Terminal. Goal and business views are contextual. Open execution evidence in Trace → Source. Dual-placement Intelligent UI uses a conversation summary. Use shared SettingsState/Skeleton for loading. F6/Shift+F6 cycles visible sidebar, conversation or trace, workbench, plugin panels and composer; modals retain their focus. Closing drawers/dialogs returns focus. Narrow tests retain 375/768px and add 390px; phone targets must reach 44px, including clickable pseudo-elements, and icon controls need accessible names.

## Async state ownership

Session facts, execution results and authorization belong to the backend and SDK projection. The app coordination layer owns current session selection, connection and subscription lifetime. Remote snapshots (settings, lists and rosters) belong to the scoped resource store; components own drafts, expansion and local interactions.

A resource write commits a new version. Reads started before that commit cannot publish either data or errors over it; writes to the same resource share a queue across component lifetimes. Autosave coalesces each editor's unsent full-value replacements at the latest intent's position; an older failure cannot stop the newer value. Operations that read and modify the latest snapshot keep FIFO ordering. After an await, session and roster operations must recheck their selection or request identity before changing shared state. Obsolete work may release its own handles, but cannot reset another selection's renderer or recovery target. Module loads remain independent, with failures isolated to their region and registrations removed on unmount.

Finishing a routed page always replaces its current URL with the parent stack, even when the page came from a deep link with no owned history state. Reload and history restoration must keep that completed page closed.

Incidental URL updates preserve the raw `view` and `settings` route encoding, so page boundaries and identifiers containing slashes survive session and account metadata changes.

Completed operations publish localized results through the shell-owned feedback sink. Use one 3-second, polite `Toast` per operation ID, with no focus change. Keep field validation in `Field.error`, failures next to their operation in `StatusMessage` with an actual recovery action, and unresolved restart/rescan/reconnect/enable consequences in one notice per resource. Pending, unknown and partial outcomes are never success. Scope-only effects belong in a second toast sentence and stable help. `SettingsSaveBar` only handles unsaved edits.

Use `SettingsInput`, `SettingsTextArea`, `SettingsSelect`, `Select` and `SearchBar` for fields. They share `--agnes-input-surface` and state tokens; preserve unavailable saved values. Eligible fixed short-choice groups use `Segmented`: the same measured sliding thumb and track as the conversation/trace switch, native radio arrow keys and a visible focus state. Theme preview tiles and multi-select chips keep their own semantics. New raw inputs/selects and color literals outside web-ui are rejected by the explicit legacy ratchet.


Segmented is only for **2–5 short labels**, with a fixed small option count, no descriptions or sub-text, and labels that fit one line in both Chinese and English. A `radiogroup` is a selection semantic, not a presentation requirement. Use the existing descriptive `SettingsChoice` radio option list for titles with descriptions, source/version/capabilities, or long labels; use `Select` for long lists. Runtime/plugin-driven choices use descriptive rows or a Select, never Segmented. Preserve all option information and existing save/confirmation behavior. Do not shorten labels or remove descriptions to make a group fit Segmented. The UI guard permits descriptive radio groups and rejects hand-written segmented presentation, dynamic counts and out-of-range fixed counts. Translation fit is reviewed in both locales.

The expanded desktop sidebar follows the 288px reference: 16px horizontal gutters, 20px top clearance, 28px navigation rows with 2px gaps, 20px icons and neutral selected pills. In the browser, CSS places Search beside the brand and Collapse. The macOS desktop app uses the caption positions specified above. Both use the same accessible controls. Settings aligns with the navigation icons when the account slot is empty and moves to the trailing edge when populated. Workspace groups retain their existing collapse behavior with an inset guide line. Account details come from the existing footer slot.

In the default light theme, sidebar conversation and folder names use `#424656`, and section headings such as Projects use the tertiary text color `#5E636E`. Conversation names and section headings use 13px regular with 150% line height. Folder names use 13px medium with a 16px line height.

Installed plugin cards share the centered 776px content cap. Cards use 16px insets and gaps, 12px icon/content and action gaps, 8px metadata gaps and 4px between title and description. Search keeps a 12px trailing icon inset. At full desktop width, tabs, filters and search stay at the top of the shared page scrollport over an opaque row on both plugin catalogs. Narrow layouts wrap the existing filters without changing search, switch or menu behavior.

The plugin page reserves the header action height even on tabs without an action. At full desktop width, every tab uses the same gap below the tab strip, including the catalogs with inline filters. Each tab keeps its own scroll position.

Plugin marketplace cards use the same 776px content cap, with three columns at full width and fewer columns as space shrinks. Card insets and both grid gaps are 16px; icon/title gaps are 12px, card section gaps 16px, and capability/version and version/chevron gaps 4px. Existing catalog data, filters, version selection, installation and error actions retain their owners.

Marketplace cards keep origin beneath the title and version metadata in the footer, including a static version for single-version entries. Plugin source and capability filters and version pickers use the shared `TextSelect`. Its anchored menu uses 8px outer and row padding, 36px rows, 2px row gaps, and 13px text at 150% line height. It sizes to the labels between 170px and 320px, within the viewport, and uses theme tokens for the menu surface, selected row and text. On cards with multiple versions, the menu opens over the gallery without resizing the cards. Installed status is a neutral text block; install/review actions keep their handlers and permission state.

The light Graphite and Agnes palettes use brand `#3248AF` and its 5% tint. The page uses `#FAFAFA`, the sidebar `#F0F0F0`, the composer frame `#EFF0F3`, and inputs and cards use white. Selection uses `#E0E0E3`, segmented tracks `#E7E7E7`, soft fills `#F1F1F2`, tags and list lines `#E2E3E9`, user bubbles `#E6E8F2`, and the settings rail `#F4F4F4`. Primary text uses `#191C1D`, sidebar text `#424656`, secondary text `#596170`, and tertiary and auxiliary text `#5E636E`. The secondary and tertiary colors keep at least 4.5:1 contrast on the surfaces where their text appears, including selected rows and hints. Input placeholders use `#6B7280`, shared disabled buttons use `#626774`, and muted decorative labels use `#B2BCD0`. Icons use `#676D83` or `#B1B1B1`, dividers use `#E9EAF0`, and input borders use `#CED1E0`. Dark and alternate palettes retain their own mappings.

The desktop settings rail is `12.5rem` wide (200px at a 16px root) and keeps the navigation icons. The selected row uses a gray fill and primary text. Check back navigation, scrolling and focus restoration at narrow widths.

Use `PushPage` for new forms and details and `ConfirmDialog` for a single confirmation. The [overlay guard](../../tools/guards/src/no-drawers-dialogs.test.ts) restricts new `Drawer`, `Dialog` and `Modal` usage.
