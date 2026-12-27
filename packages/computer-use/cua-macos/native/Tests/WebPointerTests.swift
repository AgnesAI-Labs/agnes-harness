import AppKit
import WebKit
import XCTest

@testable import CUAFeatures

// Local rendering and event semantics only. No activation, network loads,
// system input, or claim of cross-process permission / delivery.
final class WebPointerTests: XCTestCase {
  @MainActor
  func testLocalPageReceivesPointerGestures() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_POINTER_LAB"] == "1")
    _ = NSApplication.shared
    let rect = CGRect(x: 0, y: 0, width: 380, height: 180)
    let window = NSWindow(contentRect: rect, styleMask: .titled, backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.animationBehavior = .none
    defer { PointerLab.close(window) }
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let view = WKWebView(frame: rect, configuration: config)
    window.contentView = view
    window.orderBack(nil)
    window.makeFirstResponder(view)
    try PointerLab.checkPlacement(window)
    view.loadHTMLString("""
      <!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
      <style>
      input {position:absolute;left:20px;top:20px;width:30px;height:30px;margin:0}
      #middleTarget {left:100px}
      p {position:absolute;left:20px;top:80px;margin:0;font:20px/32px monospace}
      </style>
      <input type="checkbox"><input id="middleTarget" type="checkbox"><p>sample text</p>
      <script>
      window.middle = 0
      document.querySelector('#middleTarget').addEventListener('auxclick', e => {
        if (e.isTrusted && e.button === 1) window.middle++
      })
      </script>
      """, baseURL: nil)
    func waitFor(_ expression: String) async throws {
      let limit = ContinuousClock.now + .seconds(3)
      repeat {
        if try await view.evaluateJavaScript(expression) as? Bool == true { return }
        try await Task.sleep(for: .milliseconds(20))
      } while ContinuousClock.now < limit
      throw NSError(domain: "LocalPage", code: 1, userInfo: [NSLocalizedDescriptionKey: expression])
    }
    try await waitFor("document.readyState === 'complete' && window.middle === 0")
    let cursor = try XCTUnwrap(CGEvent(source: nil)?.location)
    let geometry = FrameGeometry(bounds: rect, width: 760, height: 360)
    let box = CGRect(x: 40, y: 40, width: 60, height: 60)
    let point = try geometry.pointer(70, 70, pixel: true, revealed: [box])
    // NSEvent.mouseEvent defaults otherMouse to button 0. Bridge the
    // production button number into a window-local AppKit event.
    func send(_ pair: PointerPair, _ type: CGEventType, at p: CGPoint) throws {
      let input = try pair.event(type, at: p, tag: 101)
      let source = try XCTUnwrap(NSEvent(cgEvent: input))
      let local = CGPoint(x: input.location.x, y: rect.height - input.location.y)
      let shell = try XCTUnwrap(NSEvent.mouseEvent(
        with: source.type, location: local, modifierFlags: source.modifierFlags,
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
        context: nil, eventNumber: 1, clickCount: source.clickCount, pressure: 1))
      let cg = try XCTUnwrap(shell.cgEvent)
      cg.setIntegerValueField(.mouseEventButtonNumber, value: Int64(source.buttonNumber))
      let event = try XCTUnwrap(NSEvent(cgEvent: cg))
      let receiver = try XCTUnwrap(view.hitTest(event.locationInWindow))
      switch event.type {
      case .leftMouseDown: receiver.mouseDown(with: event)
      case .leftMouseUp: receiver.mouseUp(with: event)
      case .otherMouseDown: receiver.otherMouseDown(with: event)
      case .otherMouseUp: receiver.otherMouseUp(with: event)
      case .leftMouseDragged: receiver.mouseDragged(with: event)
      default: throw Refusal.forbidden
      }
    }
    func click(_ button: PointerRequest.Button, at point: CGPoint) throws {
      let pair = PointerPair(button: button, flags: 0, clicks: 1, start: point, end: nil)
      try send(pair, button.down, at: point)
      try send(pair, button.up, at: point)
    }
    try click(.left, at: point)
    try await waitFor("document.querySelector('input').checked")
    // Some renderers also toggle a checkbox on auxiliary activation.
    // Use a distinct receiver and verify the first checkbox stays checked.
    let middle = try geometry.pointer(303, 195, pixel: false, revealed: [])
    try click(.middle, at: middle)
    try await waitFor("window.middle === 1")
    let from = try geometry.pointer(56, 530, pixel: false, revealed: [])
    let to = try geometry.pointer(240, 530, pixel: false, revealed: [])
    let drag = PointerPair(button: .left, flags: 0, clicks: 1, start: from, end: to,
      drag: .init(duration: 160, steps: 10))
    try send(drag, .leftMouseDown, at: from)
    let motion = PointerMotion(from: from, to: to, drag: drag.drag)
    for step in 0..<10 {
      let p = try XCTUnwrap(motion.next(now: motion.began + .milliseconds(step * 16)))
      try send(drag, .leftMouseDragged, at: p)
      try await Task.sleep(for: .milliseconds(16))
    }
    try send(drag, .leftMouseUp, at: to)
    try await waitFor("getSelection().toString() === 'sample' && window.middle === 1")
    let result = try await view.evaluateJavaScript(
      "JSON.stringify([document.querySelector('input').checked, window.middle, getSelection().toString()])")
    XCTAssertEqual(result as? String, #"[true,1,"sample"]"#)
    print("WebKit result=\(result ?? "unknown")")
    XCTAssertTrue(CGEvent(source: nil)?.location == cursor)
  }
}
