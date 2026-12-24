import AppKit
import XCTest

@testable import CUAFeatures

final class WindowActivityTests: XCTestCase {
  private func assertStale<T>(_ operation: @autoclosure () throws -> T,
    file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertThrowsError(try operation(), file: file, line: line) { error in
      guard case Refusal.stale = error else {
        return XCTFail("Expected STALE_TARGET, got \(error)", file: file, line: line)
      }
    }
  }

  func testMissingScreenMappingDropsOldNumberWithoutClearingEvents() throws {
    let events = WindowActivity()
    events.publish(["w": .init(pid: 7, id: 33, since: 1)])
    events.publish(["w": .init(pid: 7, id: nil, since: 3)])
    try events.select("w")
    XCTAssertTrue(events.record(pid: 7, id: 42, time: 2))
    events.publish(["w": .init(pid: 7, id: 33, since: 4)])
    assertStale(try events.select("w"))
  }

  func testUnknownRecipientRetiresOnlyPossibleWindows() throws {
    let events = WindowActivity()
    events.publish([
      "one": .init(pid: 71, id: 11, since: 1),
      "two": .init(pid: 71, id: 12, since: 1),
      "unknown": .init(pid: 71, id: 0, since: 1),
      "later": .init(pid: 71, id: 11, since: 3),
    ])
    try events.select("one")
    XCTAssertTrue(events.record(pid: 0, id: 11, time: 2))
    assertStale(try events.select("one"))
    assertStale(try events.select("unknown"))
    try events.select("later")
    try events.select("two")
    XCTAssertTrue(events.receive(.keyUp, windowNumber: 0, time: 2, cg: nil))
    assertStale(try events.select("two"))
    try events.select("later")
    XCTAssertTrue(events.receive(.keyDown, windowNumber: 0, time: .nan, cg: nil))
    assertStale(try events.select("later"))
  }

  func testInputDuringFinalGuardRefusesAsStaleWithoutLatchingSibling() throws {
    let events = WindowActivity()
    let fence = SessionFence(windowActivity: events)
    try fence.open("lease", 1)
    events.publish(["one": .init(pid: 71, id: 11), "two": .init(pid: 71, id: 12)])
    try events.select("one")
    let before = fence.activity
    var writes = 0
    let focus = ShowContext(front: 71, receiver: "one", spaces: ["display": 1])
    for changed in [
      ShowContext(front: 72, receiver: "one", spaces: ["display": 1]),
      ShowContext(front: 71, receiver: "two", spaces: ["display": 1]),
    ] {
      try fence.guarding(activity: before, { try focus.check(changed) }) {
        assertStale(try fence.dispatch("lease", epoch: 1, action: "focus", activity: before) {
          writes += 1
        })
      }
    }
    try fence.guarding(activity: before, {
      try events.select("two")
      try events.select("one")
    }) {
      assertStale(try fence.dispatch("lease", epoch: 1, action: "switched", activity: before) {
        writes += 1
      })
    }
    try fence.guarding(activity: before, { events.record(pid: 71, id: 11) }) {
      assertStale(try fence.dispatch("lease", epoch: 1, action: "old", activity: before) {
        writes += 1
      })
    }
    XCTAssertEqual(writes, 0)
    assertStale(try fence.acceptReview(before, current: fence.activity, allowed: false))
    try events.select("two")
    try fence.dispatch("lease", epoch: 1, action: "sibling", activity: fence.activity) {
      writes += 1
    }
    XCTAssertEqual(writes, 1)
  }

  func testSelectionChangeCannotRebaseAReviewedKeyOrItsLastDispatchCheck() throws {
    for change in ["switch", "restore", "republish", "withdraw", "relist", "revoke"] {
      let events = WindowActivity()
      let fence = SessionFence(windowActivity: events)
      try fence.open("key", 1)
      let windows: [String: WindowActivity.Recipient] = [
        "one": .init(pid: 71, id: 11, since: 1), "two": .init(pid: 71, id: 12, since: 1),
      ]
      events.publish(windows)
      try events.select("one")
      let before = fence.activity
      var sent = 0
      try fence.dispatch("key", epoch: 1, action: "press", activity: before) {
        let owner = KeyGuardian.Owner(lease: "key", action: "press", epoch: 1)
        XCTAssertTrue(fence.holding(owner, activity: before))
        switch change {
        case "switch": try events.select("two")
        case "restore":
          try events.select("two")
          try events.select("one")
        case "republish": events.publish(windows)
        case "withdraw": events.publish([:])
        case "relist":
          events.publish(windows)
          try events.select("one")
        default: _ = try fence.stop("key", epoch: 2)
        }
        XCTAssertFalse(fence.holding(owner, activity: before), change)
        if (try? fence.checkDispatch("key", epoch: 1, action: "press", activity: before)) != nil {
          sent += 1
        }
      }
      XCTAssertEqual(sent, 0, change)
      if change != "revoke" {
        if change == "withdraw" { events.publish(windows) }
        try events.select("two")
        try fence.dispatch("key", epoch: 1, action: "fresh", activity: fence.activity) { sent += 1 }
        XCTAssertEqual(sent, 1)
      }
    }
  }

  func testFinalLeaseCheckDoesNotMissTargetActivityOrLatchItsSibling() throws {
    let events = WindowActivity()
    let now = ContinuousClock.now
    var pending = false
    let fence = SessionFence(windowActivity: events, now: {
      // Deliver a queued event as the lease expiry is checked, after the AX guard.
      if pending {
        pending = false
        events.record(pid: 71, id: 11, time: 2)
      }
      return now
    })
    try fence.open("lease", 1)
    events.publish(["one": .init(pid: 71, id: 11, since: 1), "two": .init(pid: 71, id: 12, since: 1)])
    try events.select("one")
    let before = fence.activity
    pending = true
    assertStale(try fence.dispatch("lease", epoch: 1, action: "old", activity: before) { XCTFail() })
    try events.select("two")
    try fence.dispatch("lease", epoch: 1, action: "fresh", activity: fence.activity) {}

    // A held route outlives dispatch. Changing selection alone is harmless,
    // but an event for its original recipient during the lease check is not.
    events.publish(["new": .init(pid: 71, id: 11, since: 1), "two": .init(pid: 71, id: 12, since: 1)])
    try events.select("two")
    let owner = KeyGuardian.Owner(lease: "lease", action: "held", epoch: 1)
    let baseline = fence.activity
    XCTAssertTrue(fence.holdingLease(owner, target: "new", activity: baseline))
    pending = true
    XCTAssertFalse(fence.holdingLease(owner, target: "new", activity: baseline))
    try fence.checkInput(baseline)
  }

  func testDispatchedWriteRetiresPeerPlanAndHoldButNotWriterOrSibling() throws {
    let reader = WindowActivity(), writer = WindowActivity()
    let a = SessionFence(windowActivity: reader), b = SessionFence(windowActivity: writer)
    try a.open("a", 1)
    try b.open("b", 1)
    let windows: [String: WindowActivity.Recipient] = [
      "old": .init(pid: 72, id: 11), "sibling": .init(pid: 72, id: 12),
      "other": .init(pid: 73, id: 11),
    ]
    reader.publish(windows)
    writer.publish(["differentToken": .init(pid: 72, id: 11)])
    try reader.select("old")
    try writer.select("differentToken")
    let prepared = WindowCommand(lease: "a", operation: "op", action: "closeWindow",
      target: "old", epoch: 1, mechanism: .close, deadline: .now + .seconds(2))
    let baseline = a.activity
    let owner = KeyGuardian.Owner(lease: "a", action: "held", epoch: 1)
    try b.dispatch("b", epoch: 1, action: "refused", activity: b.activity) {}
    try a.checkInput(baseline)
    XCTAssertTrue(a.holdingLease(owner, target: "old", activity: baseline))
    try b.dispatch("b", epoch: 1, action: "write", activity: b.activity) {
      try b.checkDispatch("b", epoch: 1, action: "write", activity: b.activity)
      writer.didDispatch("differentToken")
      // New-document creation drops its old catalog before verifying the result.
      writer.publish([:])
      XCTAssertFalse(b.holding(.init(lease: "b", action: "write", epoch: 1), activity: b.activity))
      try b.checkDispatch("b", epoch: 1, action: "write", activity: b.activity)
    }
    assertStale(try prepared.run(access: a, activity: baseline, resolve: { .close }) {
      _ in XCTFail("Stale window received input")
    })
    reader.publish(windows)
    assertStale(try reader.select("old"))
    for target in ["sibling", "other"] {
      try reader.select(target)
      try a.checkInput(a.activity)
    }
    reader.publish(["fresh": .init(pid: 72, id: 11)])
    try reader.select("fresh")
    try a.dispatch("a", epoch: 1, action: "new", activity: a.activity) {}
    try b.checkInput(0)
  }

  func testDispatchUsesAXIdentityWhenWindowNumberIsMissing() throws {
    let reader = WindowActivity(), writer = WindowActivity()
    // Local opaque handles only. No AX reads or event delivery.
    let first = AXUIElementCreateApplication(81), second = AXUIElementCreateApplication(82)
    reader.publish([
      "one": .init(pid: 81, id: nil, ax: first),
      "two": .init(pid: 81, id: nil, ax: second),
      "ambiguous": .init(pid: 81, id: nil),
    ])
    let fence = SessionFence(windowActivity: reader)
    try fence.open("a", 1)
    let owner = KeyGuardian.Owner(lease: "a", action: "held", epoch: 1)
    XCTAssertTrue(fence.holdingLease(owner, target: "one", activity: 0))
    writer.publish(["w": .init(pid: 81, id: 11, ax: first)])
    try reader.select("two")
    writer.didDispatch("w")
    XCTAssertEqual(reader.count, 0)
    XCTAssertFalse(reader.stale)
    assertStale(try reader.select("one"))
    assertStale(try reader.select("ambiguous"))
    XCTAssertFalse(fence.holdingLease(owner, target: "one", activity: 0))
    reader.publish(["fresh": .init(pid: 81, id: 11, ax: first)])
    XCTAssertFalse(fence.holdingLease(owner, target: "one", activity: 0))

    reader.publish([
      "fresh": .init(pid: 81, id: 11, ax: first),
      "parked": .init(pid: 81, id: nil, ax: second),
    ])
    try reader.select("parked")
    XCTAssertFalse(reader.record(pid: 81, id: 11))
    assertStale(try reader.select("fresh"))
    try fence.checkInput(0)
    // An unmapped number cannot rule out the parked window.
    XCTAssertTrue(reader.record(pid: 81, id: 12))
  }

  func testDelayedKeyboardWithoutWindowRetiresAllCandidatesInRecipientProcess() throws {
    let external = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false))
    external.setIntegerValueField(.eventSourceUnixProcessID, value: 0)
    external.setIntegerValueField(.eventTargetUnixProcessID, value: 71)
    for type: NSEvent.EventType in [.keyDown, .keyUp, .flagsChanged] {
      // Focus may have moved by the time the monitor receives a queued key.
      let delayed = WindowActivity()
      delayed.publish([
        "first": .init(pid: 71, id: 11, ax: AXUIElementCreateApplication(71), since: 1),
        "second": .init(pid: 71, id: 12, ax: AXUIElementCreateApplication(72), since: 1),
        "elsewhere": .init(pid: 72, id: 13, since: 1),
      ])
      try delayed.select("first")
      XCTAssertTrue(delayed.receive(type, windowNumber: 0, time: 2, cg: external))
      assertStale(try delayed.select("first"))
      assertStale(try delayed.select("second"))
      try delayed.select("elsewhere")
    }
  }

  func testOnlyDeliveredInputRetiresTargetAndReleasesAreSourceBound() throws {
    let child: pid_t = 70001
    let registeredTag: Int64 = 3456
    WindowActivity.registerRelease(sender: child, target: 71, tag: registeredTag)
    func release(_ sender: pid_t, target: pid_t = 71, tag: Int64 = registeredTag) throws -> CGEvent {
      let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false))
      event.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(sender))
      event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(target))
      event.setIntegerValueField(.eventSourceUserData, value: tag)
      return event
    }
    XCTAssertFalse(try WindowActivity.isOwn(release(child, tag: registeredTag + 1)))
    XCTAssertFalse(try WindowActivity.isOwn(release(child, target: 72)))
    XCTAssertFalse(try WindowActivity.isOwn(release(child + 1)))
    let parent = try release(getpid()), watcher = try release(child), external = try release(0)
    for type: NSEvent.EventType in [.keyDown, .keyUp, .flagsChanged, .leftMouseDown,
      .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged,
      .otherMouseDragged, .scrollWheel] {
      let events = WindowActivity()
      events.publish(["one": .init(pid: 71, id: 11, since: 1), "two": .init(pid: 71, id: 12, since: 1)])
      try events.select("one")
      XCTAssertFalse(events.receive(type, windowNumber: 11, time: 2, cg: parent))
      XCTAssertFalse(events.receive(.keyUp, windowNumber: 11, time: 2, cg: watcher))
      XCTAssertFalse(events.receive(.mouseMoved, windowNumber: 11, time: 2, cg: external))
      XCTAssertFalse(events.receive(.mouseEntered, windowNumber: 11, time: 2, cg: nil))
      XCTAssertFalse(events.receive(type, windowNumber: 12, time: 2, cg: external))
      XCTAssertFalse(events.stale)
      XCTAssertTrue(events.receive(type, windowNumber: 11, time: 2, cg: external))
      assertStale(try events.select("one"))
      assertStale(try events.select("two"))
    }
  }
}
