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

    // A queued renderer event may carry the host number from before the gap.
    // It can veto input, but cannot prove the current recipient.
    let delayed = WindowActivity()
    let fence = SessionFence(windowActivity: delayed)
    try fence.open("lease", 1)
    delayed.publish(["host": .init(pid: 71, id: 11, since: 1)])
    for since in [3.0, 4.0] {
      delayed.publish(["host": .init(pid: 71, id: nil, since: since),
        "sibling": .init(pid: 71, id: 12, since: 1)])
    }
    try delayed.select("host")
    let baseline = fence.activity
    XCTAssertFalse(delayed.record(pid: 72, id: 11, time: 0.5, external: true))
    XCTAssertFalse(delayed.record(pid: 72, id: 13, time: 2, external: true))
    try fence.checkInput(baseline)
    XCTAssertTrue(delayed.record(pid: 72, id: 11, time: 2, external: true))
    XCTAssertEqual(delayed.conflict, .uncertainInput)
    XCTAssertThrowsError(try fence.dispatch("lease", epoch: 1, action: "old", activity: baseline) {
      XCTFail("Queued input must stop dispatch")
    }) { XCTAssertTrue($0 is UserBusy) }
    try delayed.select("sibling")
    try fence.checkInput(fence.activity)
    assertStale(try delayed.select("host"))
    delayed.publish(["host": .init(pid: 71, id: 11, since: 5)])
    assertStale(try delayed.select("host"))
    delayed.publish(["fresh": .init(pid: 71, id: 11, since: 6)])
    try delayed.select("fresh")
    XCTAssertFalse(delayed.record(pid: 72, id: 11, time: 2, external: true))

    // Reusing the token for a different window cannot transfer a held route.
    for gap in [false, true] {
      for replacement in [WindowActivity.Recipient(pid: 8, id: 33), .init(pid: 7, id: 34)] {
        let activity = WindowActivity()
        activity.publish(["w": .init(pid: 7, id: 33)])
        if gap { activity.publish(["w": .init(pid: 7, id: nil)]) }
        activity.publish(["w": replacement])
        XCTAssertTrue(activity.isStale("w"))
        assertStale(try activity.select("w"))
      }
    }
  }

  // Integer AX objects only. No process discovery, security framework,
  // private symbol lookup or real input goes through this fixture.
  private func panelSource() -> PanelReceiver<Int> {
    PanelReceiver(
      pid: { $0 >= 50 ? 72 : 71 },
      role: { node in
        switch node {
        case 1, 50: return kAXWindowRole
        case 2: return kAXSheetRole
        default: return kAXGroupRole
        }
      },
      parent: { [2: 1, 3: 2, 4: 1, 51: 50][$0] },
      identifier: { $0 == 2 ? "open-panel" : nil },
      number: { [1: 11, 2: 12, 50: 21, 52: 22][$0] },
      children: { _ in [3, 50] },
      serverOwner: { $0 < 20 ? 71 : 72 },
      started: { $0 == 71 ? 101 : 102 },
      requireSystemService: { pid in guard pid == 72 else { throw Refusal.stale } },
      serviceFocus: { _ in (50, 51) })
  }

  func testPanelCannotInheritHostApprovalAtTheDispatchFence() throws {
    let host = AXWindowBinding(pid: 71, launched: 101, element: 1, number: 11)
    let events = WindowActivity()
    let fence = SessionFence(windowActivity: events)
    try fence.open("lease", 1)
    events.publish(["host": .init(pid: 71, id: 11)])
    try events.select("host")
    var source = panelSource()
    var writes = 0
    var liveFocus = 4
    let service = source.serviceFocus
    var modal: Bool? = false
    var linkedWindow: Int? = 1
    func dispatch(_ id: String, window: Int, target: Int, focus: Int = 4) throws {
      liveFocus = focus
      source.serviceFocus = { pid in
        if pid == host.pid { return (window, liveFocus) }
        return try service(pid)
      }
      try fence.guarding(activity: events.count, {
        try source.requireInputHost(host, focusedWindow: window, target: target, focus: focus,
          windowOf: { _ in linkedWindow }, modal: { _ in modal })
      }) {
        try fence.dispatch("lease", epoch: 1, action: id, activity: events.count) { writes += 1 }
      }
    }
    try dispatch("local", window: 1, target: 4)
    let owner = source.serverOwner
    source.serverOwner = { _ in 72 }
    assertStale(try dispatch("reused-host-number", window: 1, target: 4))
    source.serverOwner = owner
    for kind in ["open-panel", "save-panel"] {
      source.identifier = { $0 == 2 ? kind : nil }
      XCTAssertThrowsError(try dispatch(kind, window: 1, target: 4, focus: 3)) {
        XCTAssertEqual($0 as? Refusal, .forbidden)
      }
      assertStale(try dispatch("\(kind)-service", window: 1, target: 51))
      for (window, target) in [(2, 4), (1, 3), (2, 3)] {
        XCTAssertThrowsError(try dispatch("\(kind)-\(window)-\(target)", window: window, target: target)) {
          XCTAssertEqual($0 as? Refusal, .forbidden)
        }
      }
    }
    // A transient receiver can be nested under a group even when the
    // focused window is still the document and the identifier is missing.
    source.identifier = { _ in nil }
    let role = source.role
    for kind in [kAXSheetRole, "AXPopover", kAXMenuRole] {
      source.role = { node in node == 2 ? kind : try role(node) }
      for (target, focus) in [(3, 4), (4, 3), (3, 3)] {
        XCTAssertThrowsError(try dispatch("\(kind)-\(target)-\(focus)", window: 1, target: target, focus: focus)) {
          XCTAssertEqual($0 as? Refusal, .forbidden)
        }
      }
    }
    source.role = role
    modal = true
    assertStale(try dispatch("blocked", window: 1, target: 4))
    modal = nil
    assertStale(try dispatch("unknown", window: 1, target: 4))
    modal = false
    linkedWindow = 2
    assertStale(try dispatch("different-window", window: 1, target: 4))
    linkedWindow = 1
    // A renderer can share the host's AXWindow link. Neither a foreign
    // ancestor nor a local proxy for its window can inherit the grant.
    source.parent = { [4: 1, 5: 6, 6: 1][$0] }
    source.pid = { $0 == 6 ? 72 : 71 }
    assertStale(try dispatch("renderer", window: 1, target: 5))
    assertStale(try dispatch("renderer-focus", window: 1, target: 4, focus: 5))
    source.pid = { _ in 71 }
    source.number = { $0 == 5 ? 21 : 11 }
    assertStale(try dispatch("proxy", window: 1, target: 5))
    source.number = { _ in 11 }
    source.parent = { node in
      if node == 5 { liveFocus = 5 }
      return 1
    }
    assertStale(try dispatch("refocused", window: 1, target: 5))
    XCTAssertEqual(writes, 1)
  }

  func testPanelRequiresUniqueCompleteCurrentSystemReceiver() throws {
    let host = AXWindowBinding(pid: 71, launched: 101, element: 1, number: 11)
    func reject(_ reason: Refusal, file: StaticString = #filePath, line: UInt = #line,
      _ change: (inout PanelReceiver<Int>) -> Void) {
      var source = panelSource()
      change(&source)
      XCTAssertThrowsError(try source.requireHost(host, focusedWindow: 2, target: 3), file: file, line: line) {
        XCTAssertEqual($0 as? Refusal, reason, file: file, line: line)
      }
    }
    reject(.unavailable) { $0.children = { _ in throw Refusal.unavailable } }
    reject(.unavailable) { $0.children = { _ in [3] } }
    reject(.unavailable) { $0.number = { _ in nil } }
    reject(.unavailable) { $0.children = { _ in [3, 53] } }
    reject(.ambiguous) { $0.children = { _ in [50, 52] } }
    reject(.stale) { $0.serverOwner = { _ in 73 } }
    reject(.stale) { $0.serverOwner = { $0 < 20 ? 71 : 73 } }
    reject(.stale) { $0.requireSystemService = { _ in throw Refusal.stale } }
    reject(.stale) { $0.serviceFocus = { _ in (52, 51) } }
    reject(.stale) { $0.serviceFocus = { _ in (50, 52) } }
    reject(.stale) { $0.parent = { [2: 1, 3: 2, 51: 51][$0] } }
    reject(.stale) { $0.parent = { [2: 2, 3: 2, 51: 50][$0] } }
    reject(.stale) { $0.started = { _ in 102 } }
    reject(.stale) { source in
      var changed = false
      source.serviceFocus = { _ in
        defer { changed = true }
        return (50, changed ? 52 : 51)
      }
    }
    // The AX handle list may remain unchanged while the host number is
    // recycled or a local proxy starts pointing at another service window.
    for moved in [1, 7] {
      reject(.stale) { source in
        var changed = false
        source.children = { _ in [3, 7] }
        source.number = { node in
          if changed && node == moved { return moved == 1 ? 13 : 22 }
          return [1: 11, 2: 12, 7: 21, 50: 21][node]
        }
        source.serviceFocus = { _ in changed = true; return (50, 51) }
      }
    }
    reject(.stale) { source in
      var changed = false
      source.serverOwner = { $0 == 11 && changed ? 73 : ($0 < 20 ? 71 : 72) }
      source.serviceFocus = { _ in changed = true; return (50, 51) }
    }
    var restarted = false
    reject(.stale) { source in
      source.started = { $0 == 71 ? 101 : (restarted ? 103 : 102) }
      source.serviceFocus = { _ in restarted = true; return (50, 51) }
    }
    var revoked = panelSource()
    revoked.children = { _ in throw AXPermissionDenied() }
    XCTAssertThrowsError(try revoked.requireHost(host, focusedWindow: 2, target: 3)) {
      XCTAssertTrue($0 is AXPermissionDenied)
    }
  }

  func testOrdinaryHostAcceptsDeepReceiversOnlyOnTheOriginalChain() throws {
    let host = AXWindowBinding(pid: 71, launched: 101, element: 1, number: 11)
    var source = panelSource()
    // Node 100 is at depth one. The root at depth zero is also visited.
    source.pid = { _ in 71 }
    source.parent = { $0 == 100 ? 1 : $0 - 1 }
    source.children = { _ in XCTFail("Ordinary AX target queried a panel"); return [] }
    for depth in [101, 512] {
      let leaf = 99 + depth
      XCTAssertNoThrow(try source.requireHost(host, focusedWindow: 1, target: leaf))
      XCTAssertNoThrow(try source.requireHost(host, focusedWindow: 1, target: 1, focus: leaf))
      XCTAssertNoThrow(try source.requireHost(host, focusedWindow: 1, target: leaf, focus: leaf - 1))
      XCTAssertNoThrow(try source.requireHost(host, focusedWindow: 1, target: leaf, focus: leaf))
    }
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 612))
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 1, focus: 612))
    source.parent = { $0 == 101 ? 200 : $0 - 1 }
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 611))
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 1, focus: 611))
    source.pid = { $0 == 101 ? 72 : 71 }
    source.parent = { $0 == 100 ? 1 : $0 - 1 }
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 611))

    // A second window in the same process cannot stand in for the target.
    source.pid = { _ in 71 }
    source.role = { $0 == 1 || $0 == 100 ? kAXWindowRole : ($0 == 9 ? kAXApplicationRole : kAXGroupRole) }
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 101))
    source.parent = { $0 == 100 ? 9 : ($0 == 4 ? 1 : $0 - 1) }
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 101))
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 611))
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 4, focus: 611))
    assertStale(try source.requireHost(host, focusedWindow: 100, target: 611, focus: 101))
    assertStale(try source.requireHost(host, focusedWindow: 100, target: 611, focus: 611))
    assertStale(try source.requireHost(host, focusedWindow: 100, target: 4, focus: 4))
    try source.requireHost(host, focusedWindow: 100, target: 4, focus: 611)
    // A local background AX action may leave focus in another verified
    // document. Two distinct windows claiming the same ID are ambiguous.
    source.serviceFocus = { _ in (100, 611) }
    func background() throws {
      try source.requireInputHost(host, focusedWindow: 100, target: 4, focus: 611,
        windowOf: { $0 == 4 ? 1 : 100 }, modal: { _ in false })
    }
    source.number = { $0 == 1 ? 11 : ($0 == 100 ? 12 : nil) }
    try background()
    source.number = { $0 == 1 || $0 == 100 ? 11 : nil }
    assertStale(try background())
  }

  func testPanelAncestryHasItsOwnHundredNodeLimit() throws {
    let host = AXWindowBinding(pid: 71, launched: 101, element: 1, number: 11)
    var source = panelSource()
    source.pid = { $0 == 50 || $0 == 51 ? 72 : 71 }
    let parent = source.parent
    source.parent = { $0 == 101 ? 2 : ($0 > 101 ? $0 - 1 : try parent($0)) }
    // 98 ordinary nodes plus the panel and the original window. Finding
    // the panel late cannot start a fresh allowance of 100 nodes.
    XCTAssertThrowsError(try source.requireHost(host, focusedWindow: 1, target: 198)) {
      XCTAssertEqual($0 as? Refusal, .forbidden)
    }
    for leaf in [199, 200, 611] {
      assertStale(try source.requireHost(host, focusedWindow: 1, target: leaf))
      assertStale(try source.requireHost(host, focusedWindow: 2, target: leaf))
      assertStale(try source.requireHost(host, focusedWindow: 1, target: 1, focus: leaf))
    }
    // A short target path can reveal a panel after a long focus chain.
    source.parent = { $0 == 100 ? 1 : ($0 > 100 ? $0 - 1 : try parent($0)) }
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 3, focus: 199))
    source.identifier = { $0 == 1 ? "save-panel" : nil }
    XCTAssertThrowsError(try source.requireHost(host, focusedWindow: 1, target: 198)) {
      XCTAssertEqual($0 as? Refusal, .forbidden)
    }
    assertStale(try source.requireHost(host, focusedWindow: 1, target: 199))
    source = panelSource()
    source.parent = { $0 >= 51 ? $0 - 1 : [2: 1, 3: 2][$0] }
    source.serviceFocus = { _ in (50, 149) }
    XCTAssertThrowsError(try source.requireHost(host, focusedWindow: 2, target: 3)) {
      XCTAssertEqual($0 as? Refusal, .forbidden)
    }
    source.serviceFocus = { _ in (50, 150) }
    assertStale(try source.requireHost(host, focusedWindow: 2, target: 3))
    XCTAssertNoThrow(try AXTraversal.validate(depth: 512, limit: 100_000))
  }

  func testUnknownRecipientRetiresOnlyPossibleWindows() throws {
    let events = WindowActivity()
    // A browser worker can receive an event carrying the host window
    // number. The PID conflict cannot prove that the host was idle.
    events.publish(["host": .init(pid: 71, id: 11, since: 1),
      "sibling": .init(pid: 71, id: 12, since: 1)])
    try events.select("host")
    XCTAssertFalse(events.record(pid: 72, id: 13, time: 2, external: true))
    XCTAssertTrue(events.record(pid: 72, id: 11, time: 2, external: true))
    XCTAssertEqual(events.conflict, .uncertainInput)
    try events.select("sibling")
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

  func testWindowInputBeforeAndAfterDispatchCannotBeReplayed() throws {
    for sent in [false, true] {
      let events = WindowActivity()
      let fence = SessionFence(windowActivity: events)
      try fence.open("lease", 1)
      events.publish(["w": .init(pid: 71, id: 11, since: 1)])
      try events.select("w")
      let before = fence.activity
      var writes = 0
      func run() throws {
        try fence.dispatch("lease", epoch: 1, action: "op", activity: before) {
          if sent {
            writes += 1
            events.didDispatch("w")
          }
          XCTAssertTrue(events.receive(.keyDown, windowNumber: 0, time: 2, cg: nil))
          try fence.checkDispatch("lease", epoch: 1, action: "op", activity: before)
          writes += 1
        }
      }
      XCTAssertThrowsError(try run()) {
        XCTAssertEqual(DiagnosticSession.failureCode($0), sent ? "UNKNOWN_OUTCOME" : "USER_BUSY")
      }
      XCTAssertThrowsError(try run())
      XCTAssertEqual(writes, sent ? 1 : 0)
    }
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

  func testDelayedInputWithoutWindowRetiresAllCandidatesInRecipientProcess() throws {
    let external = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false))
    external.setIntegerValueField(.eventSourceUnixProcessID, value: 0)
    external.setIntegerValueField(.eventTargetUnixProcessID, value: 71)
    // The pointer may have crossed a sibling while the original window
    // still owns the drag. The hit under the pointer cannot prove delivery.
    external.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: 12)
    for type: NSEvent.EventType in [.keyDown, .keyUp, .flagsChanged,
      .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
      .leftMouseUp, .rightMouseUp, .otherMouseUp] {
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
      .rightMouseDown, .otherMouseDown, .leftMouseUp, .rightMouseUp, .otherMouseUp,
      .leftMouseDragged, .rightMouseDragged,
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
