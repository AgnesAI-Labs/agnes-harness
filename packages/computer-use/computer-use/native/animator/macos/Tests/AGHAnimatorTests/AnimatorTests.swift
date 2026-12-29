import AppKit
import XCTest
@testable import AGHAnimator

final class AnimatorTests: XCTestCase {
  func testPresenceHoldsAcrossOwnersAndFades() {
    var now = ContinuousClock.now
    var presence = OverlayPresence()
    presence.hold("a", until: now.advanced(by: .seconds(1)))
    presence.hold("b", until: now.advanced(by: .seconds(2)))
    XCTAssertEqual(presence.phase(at: now, fades: true), .shown)
    now += .seconds(1.5)
    XCTAssertEqual(presence.phase(at: now, fades: true), .shown)
    now += .seconds(0.75)
    guard case .fading(let first) = presence.phase(at: now, fades: true) else {
      return XCTFail("Expected a fade after the last owner leaves")
    }
    XCTAssertLessThanOrEqual(first, 1)
    XCTAssertGreaterThan(first, 0)
    now += .seconds(0.5)
    guard case .fading(let middle) = presence.phase(at: now, fades: true) else {
      return XCTFail("Expected a continuing fade")
    }
    XCTAssertLessThan(middle, first)
    now += .seconds(0.6)
    XCTAssertEqual(presence.phase(at: now, fades: true), .gone)
    presence.hold("c", until: now.advanced(by: .seconds(1)))
    now += .seconds(1.1)
    XCTAssertEqual(presence.phase(at: now, fades: false), .gone)
  }

  func testPointerMotionTimingAndRipple() {
    XCTAssertEqual(OverlayPointerMotion.grip, 0.2)
    XCTAssertEqual(OverlayPointerMotion.duration(distance: 0.3), 0)
    XCTAssertGreaterThan(OverlayPointerMotion.duration(distance: 320), 0)
    XCTAssertEqual(OverlayPointerMotion.duration(distance: 100, drag: 250), 0.25)
    XCTAssertEqual(OverlayPointerMotion.contacts(count: 1).map(\.at), [0.075])
    XCTAssertEqual(OverlayPointerMotion.contacts(count: 2).count, 2)
    XCTAssertEqual(OverlayPointerMotion.hold(count: 1, drag: true), 0.275)
    XCTAssertEqual(OverlayPointerMotion.cooldown(elapsed: 0, pressed: false), 0)
    XCTAssertGreaterThan(OverlayPointerMotion.cooldown(elapsed: 0, pressed: true, releaseDelay: 0.3), 0)
    let ripple = OverlayPointerMotion.ripple(0.5, size: 1)
    XCTAssertGreaterThan(ripple.radius, 3)
    XCTAssertGreaterThan(ripple.fade, 0)
    XCTAssertGreaterThan(ripple.fill, 0)
    XCTAssertLessThan(ripple.fill, 1)
  }
}

extension AnimatorTests {
  @MainActor
  func testPointerSurvivesWindowRefreshAndClearsWithOwner() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_POINTER_LAB"] == "1")
    let app = NSApplication.shared
    guard NSScreen.main != nil else { throw XCTSkip("Requires a graphical login") }
    let target = NSWindow(contentRect: CGRect(x: 100, y: 100, width: 400, height: 260),
      styleMask: .borderless, backing: .buffered, defer: false)
    target.isReleasedWhenClosed = false
    target.animationBehavior = .none
    target.orderBack(nil)
    let overlay = WindowOverlay.shared
    defer { overlay.dismiss(); target.close() }
    let id = UInt32(target.windowNumber)
    let ready = ContinuousClock.now + .seconds(2)
    while (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?
      .first?[kCGWindowIsOnscreen as String] as? Bool != true {
      guard ContinuousClock.now < ready else { return XCTFail("Fixture window did not appear") }
      try await Task.sleep(for: .milliseconds(16))
    }
    let tip = CGPoint(x: 70, y: 90)
    overlay.showPoint(id, at: tip, gesture: .move, owner: "test")
    // WindowServer can notify a placement change before the gesture task starts.
    overlay.refresh()
    try await Task.sleep(for: .milliseconds(120))
    let panel = try XCTUnwrap(app.windows.first { $0 is NSPanel && $0.isVisible && $0.frame == target.frame })
    XCTAssertEqual(panel.sharingType, .readOnly)
    let layers = try XCTUnwrap(panel.contentView?.layer?.sublayers)
    let pointer = try XCTUnwrap(layers.last)
    XCTAssertFalse(pointer.isHidden)
    // Render only our own overlay. A visible empty layer or transparent aura is not a pointer.
    func hasArrow(at point: CGPoint) throws -> Bool {
      let bitmap = try XCTUnwrap(CGContext(data: nil, width: 400, height: 260,
        bitsPerComponent: 8, bytesPerRow: 1600, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
      pointer.render(in: bitmap)
      let rgba = try XCTUnwrap(bitmap.data).assumingMemoryBound(to: UInt8.self)
      for y in Int(point.y)..<Int(point.y) + 20 {
        for x in Int(point.x)..<Int(point.x) + 20 {
          // Bitmap rows run opposite to the window-local Y axis.
          let offset = (400 * (259 - y) + x) * 4
          if rgba[offset + 3] > 220 && rgba[offset + 2] > rgba[offset] { return true }
        }
      }
      return false
    }
    XCTAssertTrue(try hasArrow(at: tip))
    overlay.light(id, owner: "test")
    overlay.showPoint(id, at: CGPoint(x: 220, y: 130), gesture: .click(count: 1, hold: 0),
      owner: "test")
    let end = CGPoint(x: 300, y: 180)
    overlay.showPoint(id, at: CGPoint(x: 220, y: 130), gesture: .drag(to: end, milliseconds: 180),
      owner: "test")
    var reachedClick = false
    for _ in 0..<48 {
      try await Task.sleep(for: .milliseconds(30))
      overlay.refresh()
      if !reachedClick { reachedClick = try hasArrow(at: CGPoint(x: 220, y: 130)) }
      XCTAssertTrue(panel.isVisible)
      XCTAssertFalse(pointer.isHidden)
      XCTAssertEqual(pointer.opacity, 1)
      XCTAssertEqual(layers.first?.opacity, 1)
    }
    XCTAssertTrue(reachedClick)
    XCTAssertTrue(try hasArrow(at: end))
    XCTAssertFalse(try hasArrow(at: tip))
    overlay.clear(owner: "test")
    try await Task.sleep(for: .seconds(1.15))
    XCTAssertFalse(panel.isVisible)
  }
}
