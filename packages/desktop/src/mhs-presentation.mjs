import { readFileSync } from 'node:fs'
import { webFrameMain } from 'electron'
import { applyMhsPresentation } from './mhs-presentation-dom.mjs'

const siteOrigin = 'https://agh.agnes-ai.cn'
const frameName = 'agnes-harness-mhs'
const pages = {
  '/': 'home',
  '/collaboration/': 'collaboration',
  '/capabilities/': 'capabilities',
  '/learning/': 'learning',
  '/delivery/': 'delivery',
}

export function installMhsPresentation(contents, workbenchOrigin) {
  const css = readFileSync(new URL('./mhs-presentation.css', import.meta.url), 'utf8')
  const source = `(${applyMhsPresentation.toString()})(${JSON.stringify({ css, pages, siteOrigin, workbenchOrigin })})`

  function apply(frame) {
    if (contents.isDestroyed()) return
    if (!frame || frame.detached || frame.isDestroyed() || frame.parent !== contents.mainFrame) return
    const parent = URL.parse(contents.mainFrame.url)
    const target = URL.parse(frame.url)
    if (
      parent?.origin !== workbenchOrigin ||
      parent.pathname !== '/' ||
      parent.searchParams.get('page') !== 'mhs' ||
      frame.name !== frameName ||
      frame.origin !== siteOrigin ||
      target?.origin !== siteOrigin ||
      target.username ||
      target.password ||
      !Object.hasOwn(pages, target.pathname.replace(/\/?$/, '/').replace(/^\/en\//, '/'))
    )
      return

    // This is static, bundled presentation code. It receives no page data or native capabilities.
    // Navigation can dispose a frame while the Chromium call is in flight.
    void frame.executeJavaScript(source).catch(() => undefined)
  }

  contents.on('frame-created', (_event, { frame }) => {
    if (frame?.parent === contents.mainFrame) frame.on('dom-ready', () => apply(frame))
  })
  contents.on('did-frame-finish-load', (_event, isMainFrame, processId, routingId) => {
    if (!isMainFrame && !contents.isDestroyed()) apply(webFrameMain.fromId(processId, routingId))
  })
}
