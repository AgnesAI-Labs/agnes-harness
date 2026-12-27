import AppKit
import XCTest

@testable import CUAFeatures

#if !DEBUG
  // Test target only. A non-networked AppKit receiver exercises the compiled
  // release fence and correlation logic, without granting the Helper a source.
  private final class OfflineReceiver: NSObject {
    private(set) var deliveries = 0
    let message = ReceiverState.Message(
      nonce: UUID().uuidString, account: "actor", recipient: "stable-id", recipientKind: "group",
      content: "Hello", contentRevision: 2, attachments: 0)

    private func publish(_ button: NSButton) {
      let state = ReceiverState(
        message: message, sequence: deliveries, status: deliveries == 0 ? "draft" : "accepted")
      button.setAccessibilityIdentifier((try? JSONEncoder().encode(state))?.base64EncodedString())
    }

    func button() -> NSButton {
      let button = NSButton(title: "Store", target: self, action: #selector(receive(_:)))
      publish(button)
      return button
    }

    @objc private func receive(_ button: NSButton) {
      deliveries += 1
      publish(button)
    }
  }
#endif

final class SubmissionActivityTests: XCTestCase {
  // Replace only the event source and AX endpoint. Use Plan's dispatch baseline
  // and the actual readSubmission check on either side of the marker read.
  private func run(
    clicks: Int = 1, source: Double? = 1.5, step: Bool = true, prepared: Int = 10,
    interrupt: String = ""
  ) throws -> [String] {
    var count = 10
    let fence = SessionFence(activity: { count })
    try fence.open("lease", 1)
    try fence.observeActivity(count)
    let tracker = ActivityTracker()
    let original = ActivityTracker.Stamp(count: count, left: 3, uptime: 1)
    count += clicks
    if let source { tracker.recordDesktopClick(at: source) }
    let current = ActivityTracker.Stamp(count: count, left: UInt32(3 + clicks), uptime: 2)
    var events = [String]()
    XCTAssertTrue(Thread.isMainThread)
    _ = NSApplication.shared
    #if DEBUG
      let receiver = SampleReceiver()
    #else
      let receiver = OfflineReceiver()
    #endif
    let button = receiver.button()
    let draft = try XCTUnwrap(ReceiverState.read(button.accessibilityIdentifier()))
    defer { XCTAssertEqual(receiver.deliveries, events.contains("dispatch") ? 1 : 0) }
    do {
      let sent = try tracker.withReview(
        fence, original: original, current: current, step: step, check: {}
      ) {
        if interrupt == "takeover" { fence.takeover() }
        let activity = try SubmissionActivity(fence, prepared: prepared, step: step)
        if interrupt == "revoke" { _ = try fence.stop("lease", epoch: 2) }
        if interrupt == "before" { count += 1 }
        try fence.dispatch("lease", epoch: 1, action: "submit", activity: activity.count) {
          try fence.checkDispatch("lease", epoch: 1, action: "submit", activity: activity.count)
          events.append("dispatch")
          button.performClick(nil)
        }
        return activity
      }
      if interrupt == "after" { count += 1 }
      if interrupt == "readRevoke" { _ = try fence.stop("lease", epoch: 2) }
      try sent.checkRead(fence, lease: "lease", epoch: 1)
      events.append("read")
      let marker = try XCTUnwrap(ReceiverState.read(button.accessibilityIdentifier()))
      if interrupt == "during" { count += 1 }
      try sent.checkRead(fence, lease: "lease", epoch: 1)
      XCTAssertEqual(try marker.proof(after: draft), "accepted")
      events.append("verified")
    } catch is UserBusy { events.append("busy") } catch Refusal.stale { events.append("revoked") }
    catch Refusal.controlLost { events.append("controlLost") }
    return events
  }

  func testSingleStepUsesSameVerifiedCountForDispatchAndRead() throws {
    XCTAssertEqual(try run(), ["dispatch", "read", "verified"])
  }
  func testMissingOrStaleSource() throws {
    XCTAssertEqual(try run(source: nil), ["busy"])
    XCTAssertEqual(try run(source: 1), ["busy"])
    XCTAssertEqual(try run(clicks: 0, source: nil), ["busy"])
    XCTAssertEqual(try run(prepared: 11), ["busy"])
  }
  func testInterruptionBeforeDispatch() throws {
    XCTAssertEqual(try run(clicks: 2), ["busy"])
    XCTAssertEqual(try run(interrupt: "before"), ["busy"])
    XCTAssertEqual(try run(interrupt: "takeover"), ["busy"])
    XCTAssertEqual(try run(interrupt: "revoke"), ["revoked"])
  }
  func testReadCannotAdoptLaterInputOrRedispatch() throws {
    XCTAssertEqual(try run(interrupt: "readRevoke"), ["dispatch", "controlLost"])
    XCTAssertEqual(try run(interrupt: "after"), ["dispatch", "busy"])
    XCTAssertEqual(try run(interrupt: "during"), ["dispatch", "read", "busy"])
  }
  func testAppCoverageDoesNotExemptInput() throws {
    XCTAssertEqual(try run(step: false), ["busy"])
    XCTAssertEqual(try run(clicks: 0, source: nil, step: false), ["dispatch", "read", "verified"])
  }
}
