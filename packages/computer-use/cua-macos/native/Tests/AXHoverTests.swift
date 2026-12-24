import AppKit
import XCTest

@testable import CUAFeatures

final class AXHoverTests: XCTestCase {
  private let hover = AXHover<Int>()
  private let alternate = "AXShowAlternateUI"
  private let restore = "AXShowDefaultUI"
  private var events = [String]()
  private var enabled = Set(0...10)
  private var pairs: Set<Int> = [1, 2]
  private var invalid = Set<Int>()
  private var revalidate: (Int) -> Void = { _ in }
  private var check: () throws -> Void = {}
  private var send: () -> Bool = { true }

  private func move(_ path: [Int], target: String = "w", lease: String = "l",
    snapshot: String = "s", grant: Int = 1, epoch: Int = 1, activity: Int = 0
  ) throws -> Bool {
    let scope = AXHoverScope(lease: lease, target: target, snapshot: snapshot,
      revision: ["grantRevision": grant, "controlEpoch": epoch], activity: activity)
    let result = try hover.move(in: scope, path: { path }, inspect: { node in
      if self.invalid.contains(node) { throw Refusal.stale }
      let names = self.pairs.contains(node) ? [self.alternate, self.restore]
        : node == 3 ? [self.alternate] : node == 4 ? [self.restore] : []
      return AXHoverInfo(role: node == 0 ? kAXWindowRole : node == 5 ? kAXSheetRole : kAXGroupRole,
        enabled: self.enabled.contains(node), actions: names)
    }, validate: { node in
      if self.invalid.contains(node) { throw Refusal.stale }
      self.revalidate(node)
    }, check: check, perform: { node, action in
      self.events.append("\(node):\(action)")
      return self.send()
    })
    XCTAssertEqual(result["hoverRoute"] as? String, "accessibility")
    XCTAssertEqual(result["systemPointerMoved"] as? Bool, false)
    return try XCTUnwrap(result["dispatched"] as? Bool)
  }

  func testNearestEnabledPairAndEnteringRevealedDescendant() throws {
    enabled.remove(2)
    XCTAssertTrue(try move([3, 2, 1, 0]))
    enabled.insert(2)
    XCTAssertFalse(try move([1, 0]))
    XCTAssertFalse(try move([2, 1, 0]))
    XCTAssertTrue(try move([4, 2, 0]))
    XCTAssertTrue(try move([3, 0]))
    XCTAssertTrue(try move([3, 2, 1, 0]))
    XCTAssertEqual(events, ["1:\(alternate)", "1:\(restore)", "2:\(alternate)", "2:\(restore)", "2:\(alternate)"])
  }

  func testSheetAndWindowStopSearchAndDoNotCombineActionsOrRetry() throws {
    invalid.insert(1)
    for path in [[4, 3, 5, 1, 0], [3, 4, 0, 1]] {
      XCTAssertThrowsError(try move(path)) {
        XCTAssertEqual(($0 as? AXHoverUnavailable)?.code, "UNSUPPORTED")
        XCTAssertEqual(($0 as? AXHoverUnavailable)?.detail, "HOVER_UNAVAILABLE")
      }
    }
    XCTAssertThrowsError(try move([2, 3, 2, 0]))
    XCTAssertThrowsError(try move([2]))
    XCTAssertThrowsError(try move([2, 1, 0]))
    XCTAssertTrue(events.isEmpty)
  }

  func testChangeOfAuthorityOrWithdrawalDropsOnlyTheOldReference() throws {
    for change in 0...6 {
      events.removeAll()
      hover.clear("w")
      hover.clear("other")
      XCTAssertTrue(try move([1, 0]))
      hover.clear("other")
      XCTAssertFalse(try move([1, 0]))
      if change == 6 { hover.clear("w") }
      XCTAssertTrue(try move([2, 0], target: change == 0 ? "other" : "w",
        lease: change == 1 ? "new" : "l", snapshot: change == 2 ? "new" : "s",
        grant: change == 3 ? 2 : 1, epoch: change == 4 ? 2 : 1, activity: change == 5 ? 1 : 0))
      XCTAssertEqual(events, ["1:\(alternate)", "2:\(alternate)"])
    }
  }

  func testStaleOldNodeOrDeniedAdmissionNeverReceivesCleanup() throws {
    XCTAssertTrue(try move([1, 0]))
    invalid.insert(1)
    XCTAssertThrowsError(try move([2, 0]))
    invalid.remove(1)
    check = { throw Refusal.controlLost }
    XCTAssertThrowsError(try move([2, 0]))
    check = {}
    XCTAssertTrue(try move([2, 0]))
    XCTAssertEqual(events, ["1:\(alternate)", "2:\(alternate)"])
  }

  func testUnknownRestoreOrRevocationBetweenActionsStopsWithoutReplay() throws {
    for scenario in 0...2 {
      events.removeAll()
      XCTAssertTrue(try move([1, 0]))
      var revoked = false
      check = { if revoked { throw Refusal.controlLost } }
      send = {
        revoked = scenario == 1
        if scenario == 2 { self.pairs.remove(2) }
        return scenario != 0
      }
      XCTAssertThrowsError(try move([2, 0])) { XCTAssertEqual($0 as? Refusal, .unconfirmed) }
      XCTAssertEqual(events, ["1:\(alternate)", "1:\(restore)"])
      check = {}
      send = { true }
      pairs.insert(2)
    }
  }

  func testLossOfNewPairDuringPreflightMustNotRestoreCurrentNode() throws {
    XCTAssertTrue(try move([1, 0]))
    revalidate = { [unowned self] node in
      if node == 2 { pairs.remove(2) }
    }
    XCTAssertThrowsError(try move([2, 0])) { XCTAssertEqual($0 as? Refusal, .stale) }
    XCTAssertEqual(events, ["1:\(alternate)"])
  }

  func testUnknownInitialRevealLeavesNoRestorationOrFallback() throws {
    send = { false }
    XCTAssertThrowsError(try move([1, 0])) { XCTAssertEqual($0 as? Refusal, .unconfirmed) }
    send = { true }
    XCTAssertThrowsError(try move([4, 0])) { XCTAssertTrue($0 is AXHoverUnavailable) }
    XCTAssertEqual(events, ["1:\(alternate)"])
  }

  func testWindowLocalHitRequiresOneCompleteUnclippedBranch() throws {
    let bounds = CGRect(x: -400, y: 20, width: 300, height: 150)
    let point = CGPoint(x: -370, y: 60)
    let cell = CGRect(x: -380, y: 50, width: 24, height: 18)
    let rows: [(Int, Int?, CGRect?)] = [(0, nil, bounds), (1, 0, bounds), (2, 1, cell)]
    XCTAssertEqual(try PointerPlan.hoverHit(point, root: 0, rows: rows), 2)
    for extra: (Int, Int?, CGRect?) in [(3, 1, cell), (2, 1, cell), (3, 4, cell), (4, 4, cell)] {
      XCTAssertThrowsError(try PointerPlan.hoverHit(point, root: 0, rows: rows + [extra]))
    }
    XCTAssertThrowsError(try PointerPlan.hoverHit(point, root: 9, rows: rows))
    XCTAssertThrowsError(try PointerPlan.hoverHit(point, root: 0,
      rows: [(0, nil, bounds), (1, 0, cell.offsetBy(dx: 80, dy: 0)), (2, 1, cell)]))
    XCTAssertThrowsError(try PointerPlan.hoverHit(CGPoint(x: bounds.maxX, y: 40), root: 0, rows: rows))
  }

  func testReviewedMoveCannotChangeTargetOrBecomeAHeldGesture() throws {
    let scope = AXHoverScope(lease: "l", target: "w", snapshot: "s",
      revision: ["controlEpoch": 4, "grantRevision": 5], activity: 0)
    func admit(_ method: String = "mouseMove", _ changes: Object = [:],
      held: Bool = false, authorized: Bool = true, grant: Int = 5, epoch: Int = 4
    ) throws {
      let params: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "x": 4, "y": 12]
      let request = try PointerRequest(method: method, params: params.merging(changes) { $1 })
      try scope.admit(request, grant: grant, epoch: epoch, authorized: authorized, held: held)
    }
    XCTAssertNoThrow(try admit())
    XCTAssertNoThrow(try admit("mouseMove", ["relative": true]))
    let element = try PointerRequest(method: "mouseMove",
      params: ["appHandle": "a", "elementId": "e", "snapshotId": "s"])
    XCTAssertNoThrow(try scope.admit(element, grant: 5, epoch: 4, authorized: true, held: false))
    XCTAssertThrowsError(try admit(authorized: false))
    XCTAssertThrowsError(try admit(held: true))
    XCTAssertThrowsError(try admit(epoch: 6))
    XCTAssertThrowsError(try admit(grant: 6))
    XCTAssertThrowsError(try admit("click"))
    XCTAssertThrowsError(try admit("mouseMove", ["windowId": "peer"]))
    XCTAssertThrowsError(try admit("mouseMove", ["snapshotId": "old"]))
    let call = try signedCall("mouseMove", ["appHandle": "a", "windowId": "w", "x": 4, "y": 12])
    for route in ["accessibility", "window-message", "system-pointer", "other"] {
      var reply: Object = ["dispatched": true, "hoverRoute": route, "systemPointerMoved": false]
      if route == "accessibility" || route == "window-message" {
        XCTAssertNoThrow(try call.validateReply(reply))
      } else {
        XCTAssertThrowsError(try call.validateReply(reply))
      }
      reply["systemPointerMoved"] = true
      XCTAssertThrowsError(try call.validateReply(reply))
      reply["systemPointerMoved"] = 0
      XCTAssertThrowsError(try call.validateReply(reply))
    }
  }
}
