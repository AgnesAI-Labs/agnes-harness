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
