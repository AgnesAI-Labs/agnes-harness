# Sidebar action menu UI specification

English | [简体中文](sidebar-action-menu-ui.zh-CN.md)

<a id="侧栏操作菜单-ui-规格"></a>

This specification covers the ellipsis menus on project and session rows and the **View options** menu in the workbench sidebar. All three use the same menu component and sidebar styles. Dimensions are in CSS pixels. The project menu is the visual reference. [Sidebar menu styles](../../packages/web/public/styles/41-sidebar-appearance.css) · [Shared Menu component](../../packages/web-ui/src/ui/menu.tsx) · [Figma reference](https://www.figma.com/design/8mCUCmmEnKXPI1tWQELH3Q/Agnes-Harness?node-id=320-6955)

| Element | Specification |
| --- | --- |
| Menu container | 170 px minimum width, 16 px corner radius, 7 px vertical padding and 12 px horizontal padding |
| Surface | Solid `--agnes-bg-popover` background and `--shadow-elevation-soft` shadow |
| Action row | 38 px minimum height, 8 px horizontal padding and an 8 px gap between icon and label |
| Labels | 13 px font size, 20 px line height and `--agnes-text-primary` for regular actions |
| Icons | 16 × 16 px and `--agnes-icon-secondary` for regular actions |
| Divider | 1 px high, inset 8 px on each side, with 5 px above and below, using `--agnes-line-subtle` |
| View options groups | 12 px heading font size with an 18 px line height, 8 px horizontal padding, 4 px bottom padding and 8 px between groups |
| Selection checkmark | 14 × 14 px, using `--agnes-brand-primary`, with an 8 px gap from the label |
| Destructive action | **Remove project…** uses #D91D27 for its label and #FF3339 for its icon in light mode. Dark mode uses the theme's danger color. Session archive and restore use regular action styles. |

The menu opens below the trigger, aligned with its right edge by default. The shared component adjusts its placement near viewport edges. When opened with a mouse, the initial focused row uses its resting style until hovered. Hover uses `--agnes-bg-hover`. Keyboard focus shows a 2 px theme outline. Up and Down move between enabled actions, Enter or Space activates the focused action, and Escape closes the menu and returns focus to the trigger.

The project menu offers **New session**, an action to reveal the folder, and **Remove project…**, with a divider before removal. The reveal label is **Show in Finder** on macOS, **Show in Explorer** on Windows, and **Show in File Manager** elsewhere. The managed chats workspace provides a separate new-session button.

The session menu groups pin or unpin, rename and fork together, followed by the folder and runtime details, then archive or restore. Sessions in the managed chats workspace omit the folder action. Archived sessions offer restore and omit pin and unpin.

**View options** has three groups named **Group by**, **Filter sessions**, and **Order**. Group headings and action icons start 20 px from the menu edge. The current grouping and filter options each show a checkmark aligned to the end of the row. **Reset order** is a regular action row. The three groups with six rows have a reference height of 324 px.

Reference sizes in Simplified Chinese are 170 × 139 px for a project menu with three actions and one divider, and 170 × 264 px for a session menu with a project folder, six actions and two dividers. Width can grow with translated labels. Height follows the available rows and dividers.
