import {
  createRegionRenderer,
  SettingsAccountDialog,
  SettingsModelPane,
  webUiLocaleCatalog,
} from '@agnes/web-ui'
import { flushSync } from 'react-dom'
import { SettingsStaticPane } from './settings-panes.js'
import { SettingsLegacyRail } from './settings-shell.js'

function SettingsFixture() {
  // Keep the compatibility fixture's original provider label and Chinese setting copy.
  const text = (key: string) =>
    key === 'accounts.providerLabel' ? 'Provider' : (webUiLocaleCatalog['zh-CN'][key] ?? key)
  return (
    <>
      <form id="config-form" className="settings-shell" data-settings-view="list">
        <SettingsLegacyRail />
        <SettingsModelPane beforeAccounts={null} afterAccounts={null} />
        <SettingsStaticPane pane="appearance" />
      </form>
      <SettingsAccountDialog t={text} />
    </>
  )
}

/** Mount the same React controls for DOM-contract tests and compatibility consumers. */
export function renderSettingsMarkup(container: HTMLElement): () => void {
  const root = createRegionRenderer(container)
  flushSync(() => root.render(<SettingsFixture />))
  return () => root.unmount()
}
