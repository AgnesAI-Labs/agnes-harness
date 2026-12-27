import AppKit
import Carbon
import XCTest
@testable import CUAFeatures

// No tap or event posting. Simulate a remapped event that preserves the
// process and action tag. Only an exact pair can establish a release.
final class ParentKeyboardTests: XCTestCase {
  private func acknowledged(_ change: (CGEvent, CGEvent) -> Void) throws -> Bool {
    let receipt = try HeldKeyReceipt.left(shift: true)
    let (down, up) = try receipt.events()
    change(down, up)
    receipt.observe(.keyDown, down)
    receipt.observe(.keyUp, up)
    return receipt.received()
  }

  func testMatchingPair() throws {
    XCTAssertTrue(try acknowledged { _, _ in })
  }

  func testWrongKeyUpCannotConfirmRelease() throws {
    XCTAssertFalse(try acknowledged { _, up in
      up.setIntegerValueField(.keyboardEventKeycode, value: Int64(kVK_RightArrow))
    })
  }

  func testRemappedPairCannotConfirmIntendedKey() throws {
    XCTAssertFalse(try acknowledged { down, up in
      for e in [down, up] {
        e.setIntegerValueField(.keyboardEventKeycode, value: Int64(kVK_RightArrow))
      }
    })
  }

  func testModifiedDownCannotConfirmIntendedCombination() throws {
    XCTAssertFalse(try acknowledged { down, _ in
      down.flags = [.maskCommand, .maskNumericPad]
    })
  }

  func testWrongUpLeavesIsolationArmed() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    try demand(fd >= 0)
    defer { close(fd); try? FileManager.default.removeItem(at: url) }
    let marker = ResumeMarker(fd: fd)
    let fence = SessionFence(activity: { 0 })
    try fence.protectKeys(marker)
    let receipt = try HeldKeyReceipt.left(shift: false)
    let (down, up) = try receipt.events()
    let result = fence.keys.gesture(
      .init(lease: "l", action: "a", epoch: 1), hold: 1, marker: marker,
      alive: { true }, down: { receipt.observe(.keyDown, down) },
      release: {
        up.setIntegerValueField(.keyboardEventKeycode, value: Int64(kVK_RightArrow))
        receipt.observe(.keyUp, up)
        return receipt.received()
      })
    XCTAssertEqual(result, .isolated)
    XCTAssertThrowsError(try fence.requireControl())
    XCTAssertThrowsError(try SessionFence().protectKeys(marker))
  }

  func testControlStopDoesNotWaitOnBlockedDown() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    try demand(fd >= 0)
    defer { close(fd); try? FileManager.default.removeItem(at: url) }
    let marker = ResumeMarker(fd: fd)
    let fence = SessionFence(activity: { 0 })
    try fence.protectKeys(marker)
    try fence.open("lease", 1)
    let started = DispatchSemaphore(value: 0)
    let stopped = DispatchSemaphore(value: 0)
    let entered = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      guard entered.wait(timeout: .now() + 3) == .success else { return }
      started.signal()
      do {
        let status = try fence.stop("lease", epoch: 2)
        XCTAssertEqual(status["cleanup"] as? String, "unknown")
      } catch { XCTFail("stop failed") }
      stopped.signal()
    }
    let id = KeyGuardian.Owner(lease: "lease", action: "a", epoch: 1)
    try fence.dispatch("lease", epoch: 1, action: "a", activity: 0) {
      let result = fence.keys.tap(id, marker: marker,
        alive: { fence.holding(id, activity: 0) },
        down: {
          entered.signal()
          XCTAssertEqual(started.wait(timeout: .now() + 1), .success)
          // Stand in for a blocked OS call, with a finite deadlock escape.
          XCTAssertEqual(stopped.wait(timeout: .now() + 0.5), .success)
        }, release: { true })
      XCTAssertEqual(result, .interrupted)
    }
  }
}
