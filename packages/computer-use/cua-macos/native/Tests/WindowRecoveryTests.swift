import AppKit
import XCTest

@testable import CUAFeatures

final class WindowRecoveryTests: XCTestCase {
  func testAppShowSelectsOnlyAUniqueLiveReceiverOrSoleControllableWindow() throws {
    let candidates = ["a": 8, "b": 9]
    func select(_ focus: Int?, _ windows: [String: Int] = ["a": 8, "b": 9]) throws -> String {
      try ShowContext(front: 4, receiver: focus, spaces: ["display": 1]).target(in: windows)
    }
    XCTAssertEqual(try select(9, candidates), "b")
    XCTAssertEqual(try select(nil, ["a": 8]), "a")
    XCTAssertThrowsError(try select(9, ["a": 8]))
    XCTAssertThrowsError(try select(9, ["a": 9, "b": 9]))
    XCTAssertThrowsError(try select(nil))
    XCTAssertThrowsError(try select(nil, [:]))
  }

  func testOmittedWindowPanelOrForeignRootVetoesAppWideRecovery() throws {
    func validate(_ children: [Int], _ windows: [Int], focus: Int? = nil, expected: Int? = nil) throws {
      let roots = AXRootSources(appChildren: children, windows: windows, focused: focus)
      try WindowRecovery.checkRoots(roots, expected: expected) { node in
        switch node {
        case -1: return nil
        case 0: return kAXMenuBarRole
        case 3: return kAXSheetRole
        default: return kAXWindowRole
        }
      }
    }
    try validate([0], [])
    try validate([0, 1], [1], focus: 1, expected: 1)
    try validate([0], [1], expected: 1)
    XCTAssertThrowsError(try validate([0], [1]))
    XCTAssertThrowsError(try validate([0], [2], expected: 1))
    XCTAssertThrowsError(try validate([0], [], expected: 1))
    XCTAssertThrowsError(try validate([0, 1], []))
    XCTAssertThrowsError(try validate([0], [], focus: 1))
    XCTAssertThrowsError(try validate([0, 1, 2], [1], expected: 1))
    XCTAssertThrowsError(try validate([0, 1, 2], [1, 2], focus: 1, expected: 1))
    XCTAssertThrowsError(try validate([0, 3], [1], expected: 1))
    XCTAssertThrowsError(try validate([0, -1], []))
    XCTAssertThrowsError(try validate([0], [1], focus: 2, expected: 1))
    XCTAssertThrowsError(try validate([0], [3], expected: 3))
    XCTAssertThrowsError(try validate([0], [-1], expected: -1))
    XCTAssertThrowsError(try validate([0], [1, 1], expected: 1))
  }

  func testReopenValidatesTheLeaseBeforeRetiringAnEmptySelection() throws {
    let activity = WindowActivity()
    activity.publish([:])
    let fence = SessionFence(windowActivity: activity)
    try fence.open("app", 1)
    let plan = WindowCommand(lease: "app", operation: "show", action: "show", target: "instance",
      epoch: 1, mechanism: .reopen, deadline: .now + .seconds(2))
    let prior = activity.selection
    var sends = 0
    let result = try plan.run(access: fence, activity: 0, resolve: { .reopen }) { attempt in
      func verify() throws {
        try fence.checkDispatch("app", epoch: 1, action: "show", activity: 0)
      }
      _ = try WindowRecovery.once(attempt: attempt, check: verify,
        invalidate: { activity.publish([:]) }, send: { sends += 1 }, read: { 17 }, verify: { landed in
          XCTAssertEqual(landed, 17)
          try verify()
        }, pause: {})
      attempt.onCurrentSpace = true
      attempt.focusChanged = false
    }
    XCTAssertEqual(result.dispatch, .sent)
    XCTAssertEqual(sends, 1)
    XCTAssertNotEqual(prior, activity.selection)
  }

  func testUnknownSpaceAndRecycledWindowNumberCannotAuthorizeShow() throws {
    // Zero is a placeholder in the SPI. An entirely empty result is unknown.
    XCTAssertEqual(WindowSpace.membership([0, 7], displaySpace: 7), true)
    XCTAssertEqual(WindowSpace.membership([9, 0], displaySpace: 7), false)
    XCTAssertNil(WindowSpace.membership([0, 0], displaySpace: 7))
    XCTAssertNil(WindowSpace.membership([NSNumber(value: UInt64.max)], displaySpace: 7))
    XCTAssertThrowsError(try WindowOperation.resolve("show", minimized: true,
      active: false, focused: false, onCurrentSpace: false))
    let rect = CGRect(x: 10, y: 20, width: 300, height: 200)
    let other = WindowLayer(id: 7, pid: 22, bounds: rect, layer: 0, alpha: 1)
    let own = WindowLayer(id: 7, pid: 11, bounds: rect, layer: 0, alpha: 1)
    for sample in [[other], [own, other]] {
      XCTAssertThrowsError(try WindowLayer.checkSingle(sample, pid: 11, bounds: rect, id: 7))
    }
    XCTAssertNoThrow(try WindowLayer.checkSingle([own], pid: 11, bounds: rect, id: 7))
    let panel = WindowLayer(id: 8, pid: 11, bounds: rect, layer: 3, alpha: 1)
    XCTAssertTrue(WindowLayer.vetoesReopen([panel], pid: 11))
    XCTAssertFalse(WindowLayer.vetoesReopen([panel], pid: 22))
    var parked = own
    parked.onScreen = false
    let local = WindowSpace(current: true, orderedIn: false)
    func allowed(_ binding: WindowLayer.Association, _ space: WindowSpace, stage: Bool = false) -> Bool {
      space.permitsRecovery(binding, id: 7, bounds: rect, stageManager: stage)
    }
    XCTAssertTrue(allowed(.bound(parked), local))
    XCTAssertFalse(allowed(.bound(parked), local, stage: true))
    XCTAssertFalse(allowed(.bound(own), local))
    for match in [WindowLayer.Association.axOnly, .metadataOnly, .presentation(7)] {
      XCTAssertFalse(allowed(match, local))
    }
    for facts in [WindowSpace(current: nil, orderedIn: false), WindowSpace(current: false, orderedIn: false),
      WindowSpace(current: true, orderedIn: true), WindowSpace(current: true, orderedIn: nil)] {
      XCTAssertFalse(allowed(.bound(parked), facts))
    }
  }

  func testShowStopsAtFirstReceiverOrDisplayChangeDuringLanding() throws {
    func context(_ receiver: Int?, front: Int = 4, display: UInt64 = 3) -> ShowContext<Int, Int> {
      ShowContext(front: front, receiver: receiver, spaces: ["main": 1, "other": display])
    }
    let start = context(nil)
    var pin: Int?
    XCTAssertThrowsError(try start.observe(context(8), sent: false, selected: 8, pinned: &pin))
    XCTAssertThrowsError(try start.observe(context(9), sent: true, selected: 8, pinned: &pin))
    try start.observe(context(8), sent: true, selected: 8, pinned: &pin)
    XCTAssertEqual(pin, 8)
    for drift in [context(9), context(nil), context(8, front: 7), context(8, display: 2)] {
      XCTAssertThrowsError(try start.observe(drift, sent: true, selected: nil, pinned: &pin))
    }
    var samples = [context(8), context(8, display: 2), context(8), context(8)]
    var sends = 0
    let attempt = WindowAttempt()
    XCTAssertThrowsError(try WindowRecovery.once(attempt: attempt, check: {
      if attempt.dispatch == .sent {
        try start.observe(samples.removeFirst(), sent: true, selected: 8, pinned: &pin)
      }
    }, invalidate: {}, send: { sends += 1 }, read: { 8 }, pause: {}))
    XCTAssertEqual(sends, 1)
    XCTAssertEqual(samples.count, 2)
  }

  func testReopenRevocationAtFinalVerificationNeverReplaysOrPreservesOldTargets() throws {
    let activity = WindowActivity()
    let fence = SessionFence(windowActivity: activity)
    try fence.open("app", 1)
    let plan = WindowCommand(lease: "app", operation: "show", action: "show", target: "instance",
      epoch: 1, mechanism: .reopen, deadline: .now + .seconds(2))
    var events = [String]()
    func run() throws {
      _ = try plan.run(access: fence, activity: 0, resolve: { .reopen }) { attempt in
        func check() throws {
          try fence.checkDispatch("app", epoch: 1, action: "show", activity: 0)
        }
        _ = try WindowRecovery.once(attempt: attempt, check: check, invalidate: {
          events.append("retire")
          activity.publish([:])
        }, send: { events.append("send") }, read: { 17 }, verify: { _ in
          _ = try fence.stop("app", epoch: 2)
          try check()
        }, pause: {})
      }
    }
    XCTAssertThrowsError(try run()) { XCTAssertEqual($0 as? Refusal, .unconfirmed) }
    XCTAssertThrowsError(try run())
    XCTAssertEqual(events, ["send", "retire"])
  }
}
