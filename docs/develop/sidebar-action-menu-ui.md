# Sidebar action menu specifications

English | [简体中文](sidebar-action-menu-ui.zh-CN.md)

The project and session “…” menus and the project view settings menu share the
[sidebar styles](../../packages/web/public/styles/41-sidebar-appearance.css) and the
[Menu component](../../packages/web-ui/src/ui/menu.tsx). Measurements use CSS pixels.
The [project menu design](https://www.figma.com/design/8mCUCmmEnKXPI1tWQELH3Q/Agnes-Harness?node-id=320-6955) provides the visual reference.

| Element | Specification |
| --- | --- |
| Container | Minimum width 170 px, corner radius 16 px, padding 7 px vertically and 12 px horizontally |
| Surface | Solid `--agnes-bg-popover` background and `--shadow-elevation-soft` shadow |
| Action row | Height 38 px, horizontal padding 8 px, gap 8 px between icon and text |
| Label | Font size 13 px, line height 20 px, `--agnes-text-primary` for standard actions |
| Icon | 16 × 16 px, `--agnes-icon-secondary` for standard actions |
| Separator | Height 1 px, horizontal inset 8 px, vertical margin 5 px, `--agnes-line-subtle` |
| View settings groups | Heading size 12 px, line height 18 px, horizontal padding 8 px, bottom padding 4 px, gap 8 px between groups |
| Check mark | 14 × 14 px, `--agnes-brand-primary`, gap 8 px from the label |
| Destructive action | In light mode, “Remove project…” uses #D91D27 for text and #FF3339 for the icon. Dark mode uses the theme danger colors. Archive and restore use standard action styles. |

Menus align with the right edge of the trigger. The shared component adjusts placement near viewport edges. Opening with the mouse leaves the first item in its normal state. Hover uses `--agnes-bg-hover`. Keyboard navigation shows a 2 px theme focus outline on the active row. Arrow keys move between items, Enter or Space activates the selection, and Escape closes the menu and restores focus to the trigger.

The project menu offers a new session, opening the directory in Finder, and removing the project, with a separator before removal. The session menu groups pinning and editing, directory and runtime information, and archiving. Pin and archive state, project type and operating system determine which actions and localized labels appear.

View settings group the actions by grouping, session filter and order. Headings and action icons start 20 px from the container edge. Both grouping and filtering show a trailing check mark for the current choice. Reset order uses a standard row. With three groups and six items, the menu is 324 px high and expands to fit the labels.

In Simplified Chinese the standard project menu with three items and one separator measures 170 × 139 px. The standard session menu with a project directory, six items and two separators measures 170 × 264 px. Other languages may require more width. Height varies with the number of actions and separators.
