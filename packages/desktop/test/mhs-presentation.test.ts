import { EventEmitter } from 'node:events'
import { expect, test, vi } from 'vitest'
import { installMhsPresentation } from '../src/mhs-presentation.mjs'

const { fromId } = vi.hoisted(() => ({ fromId: vi.fn() }))
vi.mock('electron', () => ({ webFrameMain: { fromId } }))

const workbenchOrigin = 'http://127.0.0.1:4182'
const siteOrigin = 'https://agh.agnes-ai.cn'
const workbenchUrl = `${workbenchOrigin}/?page=mhs`

function harness() {
  const mainFrame = { url: workbenchUrl }
  const contents = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false })
  const frame = Object.assign(new EventEmitter(), {
    parent: mainFrame,
    name: 'agnes-harness-mhs',
    origin: siteOrigin,
    url: `${siteOrigin}/en/delivery/#contact`,
    detached: false,
    isDestroyed: () => false,
    executeJavaScript: vi.fn().mockResolvedValue(undefined),
  })
  fromId.mockReturnValue(frame)
  installMhsPresentation(contents, workbenchOrigin)
  const complete = (main = false) => contents.emit('did-frame-finish-load', {}, main, 20, 42)
  const domReady = () => {
    contents.emit('frame-created', {}, { frame })
    frame.emit('dom-ready')
  }
  return { complete, domReady, frame, mainFrame }
}

test('loads the bundled presentation on each completed document in the MHS frame', () => {
  const { complete, frame } = harness()
  complete()
  frame.url = `${siteOrigin}/collaboration/`
  complete()
  expect(frame.executeJavaScript).toHaveBeenCalledTimes(2)
  const [payload, userGesture] = frame.executeJavaScript.mock.calls[0] ?? []
  expect(payload).toContain('data-agh-mhs-desktop')
  expect(payload).toContain('.hero-header')
  expect(userGesture).toBeUndefined()
})

test('applies the presentation as soon as the trusted document is ready', () => {
  const { domReady, frame } = harness()
  domReady()
  expect(frame.executeJavaScript).toHaveBeenCalledOnce()
})

test('keeps the styling out of the main window, sibling frames, unrelated routes and other origins', () => {
  const { complete, frame, mainFrame } = harness()
  complete(true)

  mainFrame.url = `${workbenchOrigin}/?page=plugins`
  complete()
  mainFrame.url = 'http://127.0.0.1:4183/?page=mhs'
  complete()
  mainFrame.url = workbenchUrl

  frame.name = 'other-frame'
  complete()
  frame.name = 'agnes-harness-mhs'

  frame.parent = { url: workbenchUrl }
  complete()
  frame.parent = mainFrame

  for (const url of [
    'https://mhs.agnes-ai.cn/',
    'https://agh.agnes-ai.cn.example.org/',
    'http://127.0.0.1:4321/',
    `${siteOrigin}/unknown/`,
  ]) {
    frame.url = url
    frame.origin = new URL(url).origin
    complete()
  }

  frame.url = `${siteOrigin}/`
  frame.origin = siteOrigin
  frame.detached = true
  complete()

  expect(frame.executeJavaScript).not.toHaveBeenCalled()
})
