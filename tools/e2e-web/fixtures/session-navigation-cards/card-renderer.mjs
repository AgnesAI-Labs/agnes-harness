const PALETTES = {
  light: {
    text: '#111827',
    muted: '#4b5563',
    badgeBg: '#e0f2fe',
    badgeText: '#0369a1',
    doneBg: '#dcfce7',
    doneText: '#15803d',
  },
  dark: {
    text: '#f3f4f6',
    muted: '#9ca3af',
    badgeBg: '#0c4a6e',
    badgeText: '#7dd3fc',
    doneBg: '#14532d',
    doneText: '#86efac',
  },
}

export const renderers = {
  '@fixture/studio-nav-cards/task-card@1'(mount, props, api) {
    if (props.status === 'CRASH_RENDERER') {
      throw new Error('simulated custom renderer failure')
    }
    if (props.status === 'TRY_ACTION') {
      api.emitAction('forged')
    }

    const theme = api.readTheme() === 'dark' ? 'dark' : 'light'
    const palette = PALETTES[theme]

    document.documentElement.style.margin = '0'
    document.documentElement.style.padding = '0'
    document.documentElement.style.background = 'transparent'
    document.documentElement.style.overflow = 'hidden'
    document.body.style.margin = '0'
    document.body.style.padding = '0'
    document.body.style.background = 'transparent'
    document.body.style.overflow = 'hidden'

    const root = document.createElement('div')
    root.dataset.testid = 'custom-task-card'
    root.dataset.theme = theme
    root.dataset.status = props.status
    root.style.boxSizing = 'border-box'
    root.style.height = '72px'
    root.style.padding = '6px 0'
    root.style.display = 'flex'
    root.style.flexDirection = 'column'
    root.style.justifyContent = 'center'
    root.style.gap = '6px'
    root.style.overflow = 'hidden'
    root.style.fontFamily = 'system-ui, -apple-system, sans-serif'

    const topRow = document.createElement('div')
    topRow.style.display = 'flex'
    topRow.style.alignItems = 'center'
    topRow.style.gap = '8px'
    topRow.style.minWidth = '0'

    const isCompleted = props.status === 'completed' || props.status === 'done'
    const badge = document.createElement('span')
    badge.dataset.testid = 'custom-task-status'
    badge.textContent = props.status
    badge.style.display = 'inline-flex'
    badge.style.alignItems = 'center'
    badge.style.padding = '2px 8px'
    badge.style.borderRadius = '999px'
    badge.style.fontSize = '12px'
    badge.style.lineHeight = '16px'
    badge.style.fontWeight = '600'
    badge.style.background = isCompleted ? palette.doneBg : palette.badgeBg
    badge.style.color = isCompleted ? palette.doneText : palette.badgeText
    badge.style.flexShrink = '0'

    const caption = document.createElement('span')
    caption.textContent = theme === 'dark' ? 'Read-only status (dark)' : 'Read-only status (light)'
    caption.style.fontSize = '12px'
    caption.style.lineHeight = '16px'
    caption.style.color = palette.muted
    caption.style.whiteSpace = 'nowrap'
    caption.style.overflow = 'hidden'
    caption.style.textOverflow = 'ellipsis'

    topRow.append(badge, caption)

    const nameEl = document.createElement('div')
    nameEl.dataset.testid = 'custom-task-name'
    nameEl.textContent = props.name
    nameEl.style.fontSize = '14px'
    nameEl.style.lineHeight = '20px'
    nameEl.style.fontWeight = '600'
    nameEl.style.color = palette.text
    nameEl.style.whiteSpace = 'nowrap'
    nameEl.style.overflow = 'hidden'
    nameEl.style.textOverflow = 'ellipsis'

    root.append(topRow, nameEl)
    mount.replaceChildren(root)
    return () => {
      mount.replaceChildren()
    }
  },
}
