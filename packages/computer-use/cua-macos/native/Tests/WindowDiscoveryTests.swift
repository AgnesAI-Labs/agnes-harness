import AppKit
import XCTest

@testable import CUAFeatures

final class WindowDiscoveryTests: XCTestCase {
  func testMissingApplicationCanRefreshOnlyWithinTheSameProcessLifetime() throws {
    var current = true
    var reads = 0
    func resolve(_ pause: () -> Void) throws -> Int {
      try ProcessRef.resolve(current: { current }, pause: pause) {
        reads += 1
        return reads == 2 ? 7 : nil
      }
    }
    XCTAssertEqual(try resolve({}), 7)
    reads = 0
    XCTAssertThrowsError(try resolve({ current = false })) {
      XCTAssertEqual(DiagnosticSession.failureCode($0), "STALE_TARGET")
    }
    XCTAssertEqual(reads, 1)
    current = true
    reads = 0
    XCTAssertThrowsError(try ProcessRef.resolve(current: { current }, pause: {}) { () -> Int? in
      reads += 1
      return nil
    }) { XCTAssertEqual(DiagnosticSession.failureCode($0), "UNAVAILABLE") }
    XCTAssertEqual(reads, 3)
    XCTAssertThrowsError(try ProcessRef.resolve(current: { current }, pause: {
      XCTFail("process already changed during the lookup")
    }) { () -> Int? in
      current = false
      return nil
    }) { XCTAssertEqual($0 as? Refusal, .stale) }
    current = true
    XCTAssertThrowsError(try ProcessRef.resolve(current: { current }, pause: {}) {
      current = false
      return 7
    })
  }

  func testConflictingSamplesAreReplacedOnceAndNeverCombined() throws {
    var conflicts = 1
    var observedPoint: CGPoint? = CGPoint(x: 10, y: 20)
    func read() throws -> [Int] {
      try WindowDiscovery.sample(deadline: .now + .seconds(2), check: {},
        invalidate: { observedPoint = nil }) { retry in
        if retry { XCTAssertNil(observedPoint) }
        if conflicts > 0 {
          conflicts -= 1
          throw WindowDiscovery.Conflict()
        }
        return [7, 9]
      }
    }
    XCTAssertEqual(try read(), [7, 9])
    XCTAssertNil(observedPoint)
    observedPoint = CGPoint(x: 30, y: 40)
    XCTAssertEqual(try read(), [7, 9])
    XCTAssertNotNil(observedPoint)
    conflicts = 2
    XCTAssertThrowsError(try read()) { XCTAssertEqual(DiagnosticSession.failureCode($0), "UNAVAILABLE") }
    var revoked = false
    XCTAssertThrowsError(try WindowDiscovery.sample(deadline: .now + .seconds(2),
      check: { if revoked { throw CancellationError() } }, invalidate: {}) { _ in
        revoked = true
        throw WindowDiscovery.Conflict()
      }) { XCTAssertTrue($0 is CancellationError) }
  }

  func testApplicationWindowReadRecoversOnlyFromBusyAX() throws {
    var reads = 0
    let found: [Int] = try WindowDiscovery.applicationWindows(
      deadline: .now + .seconds(2), check: {}, pause: {}
    ) {
      reads += 1
      return reads < 3 ? (.cannotComplete, nil) : (.success, [12])
    }
    XCTAssertEqual(found, [12])
    XCTAssertEqual(reads, 3)
    for status in [AXError.apiDisabled, .invalidUIElement, .noValue, .attributeUnsupported,
                   .failure, .cannotComplete] {
      reads = 0
      XCTAssertThrowsError(try WindowDiscovery.applicationWindows(
        deadline: .now + .seconds(2), check: {}, pause: {}
      ) { () -> (AXError, [Int]?) in
        reads += 1
        return (status, nil)
      })
      XCTAssertEqual(reads, status == .cannotComplete ? 3 : 1)
    }
    let layer = WindowLayer(id: 7, pid: 1, bounds: CGRect(x: 1, y: 2, width: 3, height: 4), layer: 0, alpha: 1)
    let catalog = [(layer, "Lab")]
    func exposed(_ records: [WindowLayer.Record]?, _ read: () throws -> [Int]?) throws -> [Int] {
      try WindowDiscovery.exposed(catalog: records, check: {}, read: read)
    }
    XCTAssertEqual(try exposed(catalog) { [] }, [])
    XCTAssertEqual(try exposed(catalog) { nil }, [])
    XCTAssertEqual(try exposed(catalog) { throw Refusal.unavailable }, [])
    XCTAssertThrowsError(try exposed(nil) { [] })
    XCTAssertEqual(try exposed([]) { [] }, [])
    XCTAssertEqual(try exposed(nil) { [12] }, [12])
    XCTAssertThrowsError(try exposed(catalog) { throw Refusal.stale }) { XCTAssertEqual($0 as? Refusal, .stale) }
    XCTAssertThrowsError(try exposed(catalog) { throw AXPermissionDenied() }) { XCTAssertTrue($0 is AXPermissionDenied) }
    for missing in [nil, []] as [[WindowLayer.Record]?] {
      XCTAssertThrowsError(try exposed(missing) { nil })
      XCTAssertThrowsError(try exposed(missing) { throw Refusal.unavailable })
    }
  }

  func testApplicationWindowReadStopsAtRevocationOrDeadline() {
    var revoked = false
    var reads = 0
    XCTAssertThrowsError(try WindowDiscovery.applicationWindows(
      deadline: .now + .seconds(2),
      check: { if revoked { throw AXPermissionDenied() } }, pause: { revoked = true }
    ) { () -> (AXError, [Int]?) in
      reads += 1
      return (.cannotComplete, nil)
    }) { XCTAssertTrue($0 is AXPermissionDenied) }
    XCTAssertEqual(reads, 1)
    XCTAssertThrowsError(try WindowDiscovery.applicationWindows(
      deadline: .now, check: {}, pause: {}
    ) { () -> (AXError, [Int]?) in
      XCTFail("read after deadline")
      return (.success, [])
    })
  }

  func testDisplayedMetadataRefreshesWithoutTransferringWindowAuthority() throws {
    let bounds = CGRect(x: 10, y: 40, width: 300, height: 200)
    let layer = WindowLayer(id: 7, pid: 42, bounds: bounds, layer: 0, alpha: 1)
    func sample(_ row: WindowLayer) throws -> WindowStore {
      var store = WindowStore()
      try store.supplement([(row, "Document")], pid: row.pid, app: "Lab",
        stageManager: false, space: { _ in WindowSpace(current: true, orderedIn: true) })
      return store
    }
    let preflight = try sample(layer)
    let first = try preflight.displayedForShow()
    let shown = try sample(layer)
    let second = try shown.displayedForShow(after: preflight)
    XCTAssertNotEqual(first, second)
    XCTAssertThrowsError(try shown.metadataShow(first))
    let result = try shown.metadataShow(second)
    XCTAssertEqual(try result.string("windowId"), second)
    XCTAssertEqual(result["dispatched"] as? Bool, false)
    XCTAssertEqual(result["foregroundChanged"] as? Bool, false)
    let latest = try sample(layer)
    let state = try latest.metadataState(app: "app", requested: result.string("windowId"), after: shown)
    let third = try XCTUnwrap((state["windows"] as? [Object])?.first).string("windowId")
    XCTAssertEqual(try state.string("windowId"), second)
    XCTAssertNotEqual(third, second)
    XCTAssertNotEqual(third, first)
    XCTAssertThrowsError(try latest.metadataShow(second))
    XCTAssertEqual(state["tree"] as? String, "")
    XCTAssertEqual(state["truncated"] as? Bool, true)
    XCTAssertEqual(state["hasUnreadableElements"] as? Bool, true)
    XCTAssertNil(state["nextCursor"])
    XCTAssertThrowsError(try latest.readable(first))
    XCTAssertThrowsError(try latest.readable(second))
    XCTAssertThrowsError(try latest.readable(third)) { XCTAssertTrue($0 is WindowDiscovery.NoExposedWindow) }
    XCTAssertThrowsError(try latest.metadataState(app: "app", requested: first, after: shown))
    for replacement in [
      WindowLayer(id: 8, pid: 42, bounds: bounds, layer: 0, alpha: 1),
      WindowLayer(id: 7, pid: 43, bounds: bounds, layer: 0, alpha: 1),
      WindowLayer(id: 7, pid: 42, bounds: bounds, layer: 3, alpha: 1),
      WindowLayer(id: 7, pid: 42, bounds: bounds.offsetBy(dx: 1, dy: 0), layer: 0, alpha: 1),
      WindowLayer(id: 7, pid: 42, bounds: bounds, layer: 0, alpha: 0.5),
      WindowLayer(id: 7, pid: 42, bounds: bounds, layer: 0, alpha: 1, onScreen: false),
    ] {
      let stale = try sample(replacement)
      XCTAssertThrowsError(try stale.displayedForShow(after: shown))
      XCTAssertThrowsError(try stale.metadataState(app: "app", requested: second, after: shown))
    }
    let missing = WindowStore()
    XCTAssertThrowsError(try missing.metadataState(app: "app", requested: second, after: shown))
    XCTAssertThrowsError(try missing.displayedForShow(after: shown))

    // A CG number may now belong to a verified AX row. The old metadata
    // request cannot migrate to that row or to the remaining same-frame twin.
    let twin = WindowLayer(id: 8, pid: 42, bounds: bounds, layer: 0, alpha: 1)
    let records = [(twin, "Document"), (layer, "Document")]
    var mixed = WindowStore()
    try mixed.supplement(records, pid: 42, app: "Lab")
    let oldTwin = try XCTUnwrap(mixed.catalog[8])
    let oldTarget = try XCTUnwrap(mixed.catalog[7])
    let ax = WindowDiscovery.row("window", app: "Lab", title: "Document", bounds: bounds,
      onScreen: true, currentSpace: true)
    var refreshed = WindowStore()
    try refreshed.supplement(records, pid: 42, app: "Lab", associated: [7: ax])
    XCTAssertThrowsError(try refreshed.metadataState(app: "app", requested: oldTarget, after: mixed))
    let request = try signedCall("getState", ["appHandle": "app", "windowId": oldTwin])
    let reply = try refreshed.metadataState(app: request.params.string("appHandle"),
      requested: request.params.string("windowId"), after: mixed)
    let rows = try XCTUnwrap(reply["windows"] as? [Object])
    let fresh = try XCTUnwrap(refreshed.catalog[8])
    XCTAssertEqual(try rows.map { try $0.string("windowId") }, [fresh, "window"])
    XCTAssertNotEqual(fresh, oldTwin)
    XCTAssertEqual(rows[0]["metadataOnly"] as? Bool, true)
    XCTAssertNil(rows[1]["metadataOnly"])
    for token in [oldTarget, oldTwin, fresh] {
      XCTAssertThrowsError(try refreshed.explicitTarget(token))
    }
  }

  func testShowContractOnOriginalSpace() throws {
    struct Scenario: Decodable {
      let name: String
      let current: Bool?
      let explicit, metadata, allowed: Bool
    }
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../cua-testkit/vectors/window-show.json")
    let cases = try JSONDecoder().decode([Scenario].self, from: Data(contentsOf: file))
    XCTAssertFalse(cases.isEmpty)
    for sample in cases {
      let bounds = CGRect(x: 10, y: 20, width: 300, height: 200)
      let layer = WindowLayer(id: 7, pid: 42, bounds: bounds, layer: 0, alpha: 1,
        onScreen: sample.current == true)
      let space = WindowSpace(current: sample.current, orderedIn: true)
      func inventory() throws -> WindowStore {
        var store = WindowStore()
        try store.supplement([(layer, "Document")], pid: 42, app: "Lab",
          stageManager: false, space: { _ in space })
        return store
      }
      let prior = try inventory()
      let token = sample.metadata ? try XCTUnwrap(prior.catalog[7]) : "doc"
      var params: Object = ["appHandle": "app"]
      if sample.explicit { params["windowId"] = token }
      let request = try signedCall("show", params)
      if sample.metadata {
        let fresh = try inventory()
        if request.params["windowId"] != nil {
          XCTAssertFalse(sample.allowed)
          XCTAssertThrowsError(try prior.explicitTarget(token)) {
            XCTAssertEqual(DiagnosticSession.failureCode($0), "WINDOW_NOT_EXPOSED")
          }
          XCTAssertThrowsError(try fresh.explicitTarget(token)) { XCTAssertEqual($0 as? Refusal, .stale) }
          XCTAssertThrowsError(try fresh.metadataShow(token))
        } else if sample.allowed {
          let result = try fresh.metadataShow(fresh.displayedForShow(after: prior))
          XCTAssertNotEqual(try result.string("windowId"), token)
          XCTAssertEqual(result["dispatched"] as? Bool, false)
          XCTAssertEqual(result["foregroundChanged"] as? Bool, false)
        } else {
          XCTAssertThrowsError(try fresh.displayedForShow(after: prior))
        }
        continue
      }
      let fence = SessionFence(activity: { 0 })
      try fence.open("lab", 1)
      let plan = WindowCommand(lease: "lab", operation: request.operation, action: request.method,
        target: token, epoch: 1, mechanism: .satisfied, deadline: .now + .seconds(1))
      let match = try WindowLayer.associations([(layer, "Document")], pid: 42,
        peers: [bounds], numbers: [nil])[0]
      if layer.onScreen {
        let cover = WindowLayer(id: 8, pid: 43, bounds: bounds, layer: 0, alpha: 1)
        XCTAssertEqual(WindowLayer.visibility([cover, layer], pid: 42, bounds: bounds), .occluded)
      }
      for unbound in [WindowLayer.Association.metadataOnly, .presentation(7), .axOnly] {
        XCTAssertFalse(WindowDiscovery.displayed(unbound, id: 7, bounds: bounds, space: space, stageManager: false))
      }
      XCTAssertFalse(WindowDiscovery.displayed(match, id: 8, bounds: bounds, space: space, stageManager: false))
      XCTAssertFalse(WindowDiscovery.displayed(match, id: 7, bounds: bounds, space: space, stageManager: true))
      let attempt = try plan.run(access: fence, activity: 0, resolve: {
        guard WindowDiscovery.displayed(match, id: 7, bounds: bounds, space: space, stageManager: false)
        else { throw Refusal.unavailable }
        return .satisfied
      }) { _ in XCTFail("An idempotent show must not send an event") }
      XCTAssertEqual(attempt.dispatched, false, sample.name)
      XCTAssertEqual(attempt.focusChanged, false)
    }
  }

  func testParkedSiblingVetoesHandoffWithoutHidingVisibleTarget() throws {
    let bounds = CGRect(x: 10, y: 40, width: 300, height: 200)
    let shown = WindowLayer(id: 7, pid: 42, bounds: bounds, layer: 0, alpha: 1)
    let other = WindowLayer(id: 8, pid: 42, bounds: bounds.offsetBy(dx: 310, dy: 0),
                            layer: 0, alpha: 1, onScreen: false)
    let layers = [shown, other]
    XCTAssertEqual(WindowSpace.membership([7, 8], displaySpace: 7), true)
    XCTAssertEqual(WindowSpace.membership([9], displaySpace: 7), false)
    for invalid: [NSNumber] in [[], [0], [-1], [true], [7, 0.5]] {
      XCTAssertNil(WindowSpace.membership(invalid, displaySpace: 7))
    }
    XCTAssertNil(WindowSpace.membership([7], displaySpace: 0))
    let remote = WindowSpace(current: false, orderedIn: true)
    XCTAssertTrue(remote.displayed(onScreen: false, stageManager: false))
    XCTAssertFalse(remote.displayed(onScreen: true, stageManager: false))
    XCTAssertFalse(remote.displayed(onScreen: false, stageManager: true))
    XCTAssertFalse(WindowSpace(current: true, orderedIn: false).displayed(onScreen: false, stageManager: false))
    XCTAssertFalse(WindowSpace(current: false, orderedIn: nil).displayed(onScreen: false, stageManager: false))
    var store = WindowStore(snapshot: WindowSnapshot(
      id: "old", instance: "app", rows: [:], inventoryConsistent: true))
    let outside = WindowLayer(id: 9, pid: 43, bounds: bounds, layer: 0, alpha: 1)
    try store.supplement([(other, "Password"), (shown, "Document"), (outside, "unrelated")],
      pid: 42, app: "Lab")
    XCTAssertEqual(store.published.count, 2)
    XCTAssertNil(store.snapshot)
    XCTAssertTrue(store.identities.isEmpty)
    XCTAssertEqual(store.published[0]["title"] as? String, "")
    XCTAssertTrue(store.published[0]["onCurrentSpace"] is NSNull)
    XCTAssertTrue(store.published.allSatisfy { $0["metadataOnly"] as? Bool == true })
    XCTAssertEqual(store.published[0]["isOnScreen"] as? Bool, false)
    XCTAssertEqual(store.published[1]["isOnScreen"] as? Bool, true)
    let token = try store.published[0].string("windowId")
    XCTAssertThrowsError(try store.readable(token)) {
      XCTAssertEqual(DiagnosticSession.failureCode($0), "WINDOW_NOT_EXPOSED")
    }
    var next = WindowStore()
    try next.supplement([(other, "New title")], pid: 42, app: "Lab",
      stageManager: false, space: { _ in remote })
    let nextToken = try next.published[0].string("windowId")
    XCTAssertNotEqual(nextToken, token)
    XCTAssertEqual(next.published[0]["onCurrentSpace"] as? Bool, false)
    XCTAssertEqual(next.published[0]["displayedOnSpace"] as? Bool, true)
    XCTAssertEqual(try next.displayedForShow(), nextToken)
    XCTAssertThrowsError(try store.displayedForShow())
    var twins = WindowStore()
    try twins.supplement([(other, "A"), (shown, "B")], pid: 42, app: "Lab", stageManager: false,
      space: { id in WindowSpace(current: id == shown.id, orderedIn: true) })
    XCTAssertThrowsError(try twins.displayedForShow())
    XCTAssertThrowsError(try next.readable(token)) { XCTAssertEqual($0 as? Refusal, .stale) }
    XCTAssertThrowsError(try next.readable(nextToken)) { XCTAssertTrue($0 is WindowDiscovery.NoExposedWindow) }
    var changed = WindowStore()
    let reused = WindowLayer(id: other.id, pid: 42, bounds: bounds, layer: 3, alpha: 1)
    try changed.supplement([(reused, "New title")], pid: 42, app: "Lab",
      stageManager: false, space: { _ in WindowSpace(current: true, orderedIn: true) })
    XCTAssertNotEqual(try changed.published[0].string("windowId"), nextToken)
    XCTAssertNil(changed.published[0]["displayedOnSpace"])
    XCTAssertThrowsError(try changed.readable(nextToken)) { XCTAssertEqual($0 as? Refusal, .stale) }
    var hidden = WindowStore()
    try hidden.supplement([(shown, "Document")], pid: 42, app: "Lab",
      stageManager: false, hidden: true, space: { _ in WindowSpace(current: true, orderedIn: true) })
    XCTAssertEqual(hidden.published[0]["isOnScreen"] as? Bool, false)
    XCTAssertNil(hidden.published[0]["displayedOnSpace"])
    XCTAssertThrowsError(try hidden.displayedForShow())
    XCTAssertThrowsError(try next.readable(store.published[1].string("windowId"))) {
      XCTAssertEqual($0 as? Refusal, .stale)
    }
    var ambiguous = WindowStore()
    XCTAssertThrowsError(try ambiguous.supplement([(shown, "A"), (shown, "B")],
      pid: 42, app: "Lab"))
    let placement = WindowPlacement(hidden: false, minimized: false, pid: 42, bounds: bounds,
      index: 0, peers: [bounds], layers: layers)
    XCTAssertEqual(placement.state, "visible")
    XCTAssertFalse(WindowDiscovery.inventoryMatches(layers, pid: 42, associated: [7]))
    XCTAssertFalse(WindowDiscovery.inventoryMatches(nil, pid: 42, associated: [7]))
    XCTAssertFalse(WindowDiscovery.inventoryMatches(layers, pid: 42, associated: [7, 9]))
    XCTAssertFalse(WindowDiscovery.inventoryMatches([shown, shown], pid: 42, associated: [7]))
    XCTAssertTrue(WindowDiscovery.inventoryMatches(layers, pid: 42, associated: [7, 8]))
    XCTAssertTrue(WindowDiscovery.inventoryMatches(layers, pid: 43, associated: []))

    let baseline = WindowSnapshot(id: "fresh", instance: "instance", rows: [:],
      inventoryConsistent: WindowDiscovery.inventoryMatches([other], pid: 42, associated: []))
    XCTAssertFalse(baseline.inventoryConsistent)
  }

  func testMinimizedDialogRequiresKnownStandardWindowAndNonModalEvidence() {
    func allowed(_ role: String, minimized: Bool = true, known: Bool = true, modal: Bool? = false)
      -> Bool
    {
      WindowRef.acceptsSubrole(role, minimized: minimized, knownStandard: known, modal: modal)
    }
    XCTAssertTrue(allowed(kAXStandardWindowSubrole, known: false))
    XCTAssertTrue(allowed(kAXDialogSubrole))
    XCTAssertFalse(allowed(kAXDialogSubrole, minimized: false))
    XCTAssertFalse(allowed(kAXDialogSubrole, known: false))
    XCTAssertFalse(allowed(kAXDialogSubrole, modal: true))
    XCTAssertFalse(allowed(kAXDialogSubrole, modal: nil))
    XCTAssertFalse(allowed(kAXSystemDialogSubrole))
  }

  func testOnlyExactNonModalSelectionAllowsRaisingAndActivationNeedsSingleWindow() throws {
    func check(_ peers: [String], activating: Bool = false) throws {
      try WindowDiscovery.checkSelection("second", in: peers, activating: activating) {
        ["first", "second"].contains($0)
      }
    }
    try check(["first", "second"])
    XCTAssertThrowsError(try check(["first", "second", "first"]))
    try check(["second"], activating: true)
    XCTAssertThrowsError(try check(["first", "second"], activating: true))
    XCTAssertThrowsError(try check(["first"]))
    XCTAssertThrowsError(try check(["second", "second"]))
    XCTAssertThrowsError(try check(["second", "dialog"]))
    XCTAssertThrowsError(
      try WindowOperation.resolve(
        "show", minimized: true, active: true, focused: false, onCurrentSpace: false))
  }

  func testWindowCommandsDistinguishNoInputFromLostReplyAndFailedReadback() throws {
    let initial = ShowContext(front: 1, receiver: "original", spaces: ["display": 3])
    XCTAssertNoThrow(try initial.check(initial))
    let unknown = ShowContext(front: 1, receiver: "original", spaces: [:])
    XCTAssertThrowsError(try unknown.check(unknown))
    let invalid = ShowContext(front: 1, receiver: "original", spaces: ["display": 0])
    XCTAssertThrowsError(try invalid.check(invalid))
    let empty = ShowContext<Int, String>(front: 1, receiver: nil, spaces: ["display": 3])
    XCTAssertThrowsError(try empty.check(initial))
    XCTAssertNoThrow(try empty.check(initial, restored: "original"))
    XCTAssertThrowsError(try empty.check(initial, restored: "other"))
    for changed in [
      ShowContext(front: 2, receiver: "original", spaces: ["display": 3]),
      ShowContext(front: 1, receiver: "other", spaces: ["display": 3]),
      ShowContext(front: 1, receiver: "original", spaces: ["display": 4]),
    ] {
      XCTAssertThrowsError(try initial.check(changed)) { XCTAssertEqual($0 as? Refusal, .stale) }
    }
    for forbidden in [WindowOperation.activate, .raise, .restoreSelected] {
      let fence = SessionFence(activity: { 0 })
      try fence.open("lab", 1)
      let command = WindowCommand(lease: "lab", operation: ref(), action: "show", target: "selected",
        epoch: 1, mechanism: forbidden, deadline: .now + .seconds(5))
      XCTAssertThrowsError(try command.run(access: fence, activity: 0, resolve: { forbidden }) { _ in
        XCTFail("show cannot dispatch a focus or layout command")
      }) { XCTAssertEqual($0 as? Refusal, .forbidden) }
    }
    for fault in ["satisfied", "changed", "yield", "takeover", "notSent", "pending", "sent", "verified",
                  "remote", "wrongSpace", "focusChanged"] {
      let fence = SessionFence(activity: { 0 })
      try fence.open("lab", 1)
      let remote = ["remote", "wrongSpace", "focusChanged"].contains(fault)
      let mechanism: WindowOperation = remote ? .restoreElsewhere :
        (fault == "satisfied" || fault == "changed" ? .satisfied : .restore)
      let command = WindowCommand(lease: "lab", operation: ref(), action: "show", target: "selected",
        epoch: 1, mechanism: mechanism, deadline: .now + .seconds(5))
      if fault == "takeover" { fence.takeover() }
      var entered = false
      func run() throws -> WindowAttempt {
        try fence.guarding(activity: 0, { if fault == "yield" { throw InputYield() } }) {
          try command.run(access: fence, activity: 0, resolve: { fault == "changed" ? .restore : mechanism }) {
            entered = true
            if fault == "notSent" { throw Refusal.stale }
            $0.dispatched = fault == "pending" ? nil : true
            if fault == "pending" { throw CancellationError() }
            if fault == "verified" || remote {
              $0.onCurrentSpace = !remote || fault == "wrongSpace"
              $0.focusChanged = fault == "focusChanged"
            }
          }
        }
      }
      if fault == "satisfied" || fault == "verified" || fault == "remote" {
        let result = try run()
        XCTAssertEqual(result.dispatched, fault != "satisfied")
        if fault == "satisfied" { XCTAssertNil(result.onCurrentSpace) }
      } else {
        XCTAssertThrowsError(try run()) {
          let expected = ["yield", "takeover"].contains(fault) ? "USER_BUSY"
            : remote || ["pending", "sent"].contains(fault) ? "UNKNOWN_OUTCOME" : "STALE_TARGET"
          XCTAssertEqual(DiagnosticSession.failureCode($0), expected)
        }
      }
      XCTAssertEqual(entered, remote || ["notSent", "pending", "sent", "verified"].contains(fault))
      if fault == "takeover" { XCTAssertThrowsError(try fence.requireControl()) }
      else { XCTAssertNoThrow(try fence.requireControl()) }
    }
  }

  func testLateWindowsReplaceOldTargetsWithoutSelectingOne() throws {
    var now = ContinuousClock.now
    let ready = now + .milliseconds(150)
    var previous = ["old-target": "old-observation"]
    let found: [String] = try WindowDiscovery.read(
      instance: "current", requested: "current", deadline: now + .seconds(1),
      check: {}, invalidate: { previous.removeAll() }, now: { now },
      pause: { now += .milliseconds($0) }
    ) {
      now < ready ? [] : ["first", "second"]
    }
    XCTAssertEqual(found, ["first", "second"])
    XCTAssertTrue(previous.isEmpty)
  }

  func testOldInstanceIsStaleAndCannotSeeReplacementWindows() {
    XCTAssertThrowsError(
      try WindowDiscovery.read(
        instance: "restarted", requested: "old", deadline: .now + .seconds(1),
        check: {}, invalidate: {}
      ) { ["replacement"] }
    ) { XCTAssertEqual($0 as? Refusal, .stale) }
  }

  func testRunningWithoutWindowsReturnsEmptyWithinOriginalDeadline() throws {
    let start = ContinuousClock.now
    var now = start
    let deadline = start + .milliseconds(180)
    var hasTarget = true
    let found: [String] = try WindowDiscovery.read(
      instance: "live", requested: "live", deadline: deadline, check: {},
      invalidate: { hasTarget = false }, now: { now }, pause: { now += .milliseconds($0) }
    ) { now >= deadline ? ["too late"] : [] }
    XCTAssertTrue(found.isEmpty)
    XCTAssertFalse(hasTarget)
    XCTAssertLessThan(now, deadline)
  }

  func testReadFailureAndProcessRestartInvalidatePriorReferences() {
    for failure in [Refusal.unavailable, .stale, .forbidden] {
      var valid = true
      XCTAssertThrowsError(
        try WindowDiscovery.read(
          instance: "live", requested: "live", deadline: .now + .seconds(1),
          check: {}, invalidate: { valid = false }
        ) { () throws -> [String] in throw failure }
      ) { XCTAssertEqual($0 as? Refusal, failure) }
      XCTAssertFalse(valid)
    }
  }

  func testCancellationDuringWaitAndSlowReadCannotPublish() {
    var cancelled = false
    XCTAssertThrowsError(
      try WindowDiscovery.read(
        instance: "live", requested: "live", deadline: .now + .seconds(1),
        check: { if cancelled { throw Refusal.stale } }, invalidate: {},
        pause: { _ in cancelled = true }
      ) { cancelled ? ["replacement"] : [] }
    ) { XCTAssertEqual($0 as? Refusal, .stale) }

    var now = ContinuousClock.now
    XCTAssertThrowsError(
      try WindowDiscovery.read(
        instance: "live", requested: "live", deadline: now + .seconds(1),
        check: {}, invalidate: {}, now: { now }
      ) {
        now += .seconds(2)
        return ["late"]
      }
    ) { XCTAssertEqual($0 as? Refusal, .unavailable) }
  }
}

#if DEBUG
  import CryptoKit

  extension WindowDiscoveryTests {
    // Opt in only on an attended, idle Mac. Never select a running app by name.
    private func withWindowLab(
      background: Bool = false, otherSpace: Bool = false,
      _ run: (ProcessRef, Pipe, (UInt8) throws -> Void) throws -> Void
    ) throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_WINDOW_LAB"] == "1")
      try XCTSkipUnless(
        Permissions.probe().ready, "WindowLab needs Accessibility and Screen Recording")
      let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      let bundle = dir.appendingPathComponent("AGHWindowLab.app")
      let contents = bundle.appendingPathComponent("Contents")
      let executable = contents.appendingPathComponent("MacOS/AGHWindowLab")
      try FileManager.default.createDirectory(
        at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: dir) }
      let id = "ai.agnes.test.windowlab"
      let info = [
        "CFBundleIdentifier": id, "CFBundleExecutable": "AGHWindowLab",
        "CFBundlePackageType": "APPL", "CFBundleVersion": "1",
      ]
      try PropertyListEncoder().encode(info).write(
        to: contents.appendingPathComponent("Info.plist"))
      let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent("Fixtures/WindowLab.swift")
      let compiler = Process()
      compiler.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
      compiler.arguments = ["swiftc", source.path, "-o", executable.path]
      try compiler.run()
      compiler.waitUntilExit()
      try demand(compiler.terminationStatus == 0)

      let child = Process()
      let commands = Pipe()
      let events = Pipe()
      child.executableURL = executable
      if otherSpace { child.arguments = ["--other-space"] }
      child.standardInput = commands
      child.standardOutput = events
      try child.run()
      defer {
        if child.isRunning { child.terminate() }
        child.waitUntilExit()
      }
      func expectEvent(_ state: UInt8) throws {
        let received = events.fileHandleForReading.readData(ofLength: 1).first
        XCTAssertEqual(received, state)
        try demand(received == state)
      }
      try expectEvent(1)
      let app = try XCTUnwrap(NSRunningApplication(processIdentifier: child.processIdentifier))
      let process = try XCTUnwrap(ProcessRef(app))
      try demand(
        process.bundle == id && process.location.path == bundle.resolvingSymlinksInPath().path)
      // A process launched through a pipe can become the active app.
      // Give focus to a disposable peer, never to a user's application.
      var witness: Process?
      let input = Pipe()
      defer {
        if let witness {
          if witness.isRunning { witness.terminate() }
          witness.waitUntilExit()
        }
      }
      if background {
        let peer = Process()
        let ready = Pipe()
        peer.executableURL = executable
        peer.arguments = ["--foreground"]
        peer.standardInput = input
        peer.standardOutput = ready
        try peer.run()
        witness = peer
        try demand(ready.fileHandleForReading.readData(ofLength: 1) == Data([1]))
        let front = try XCTUnwrap(NSRunningApplication(processIdentifier: peer.processIdentifier))
        _ = front.activate(options: [])
        let until = Date(timeIntervalSinceNow: 2)
        while (!front.isActive || app.isActive) && Date() < until {
          RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
        }
        try demand(!app.isActive && NSWorkspace.shared.frontmostApplication == front)
      }
      try withExtendedLifetime(input) { try run(process, commands, expectEvent) }
    }

    func testDirectedInputOnAnotherSpace() throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_SPACE_LAB"] == "1")
      try withWindowLab(background: true, otherSpace: true) { process, commands, expectEvent in
        let front = try XCTUnwrap(NSWorkspace.shared.frontmostApplication)
        guard front.processIdentifier != process.pid else { return XCTFail("Lab unexpectedly in front") }
        let spaces = try WindowSpace.currentDisplays()
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
        let lock = try LoginLock(path: file.path)
        defer {
          withExtendedLifetime(lock) {}
          try? FileManager.default.removeItem(at: file)
        }
        let access = SessionFence(appMode: true, activity: { 0 })
        try access.protectKeys(lock.marker)
        try access.open("lab", 1)
        let desktop = try Desktop(process: process, ownedSample: false, access: access,
          model: true, authorizedDesktop: true)
        let rows = try desktop.publicListWindows(baseline: ref(), deadline: .now + .seconds(3), check: {})
        let row = try XCTUnwrap(rows.first { $0["title"] as? String == "AGHWindowLab" })
        guard row["onCurrentSpace"] as? Bool == false && row["isOnScreen"] as? Bool == false
        else { return XCTFail("Expected an off-Space window") }
        let id = try row.string("windowId")
        try desktop.perform("getState", ["windowId": id])
        let frame = try desktop.perform("screenshot", ["windowId": id])
        let x = try frame.number("pixelWidth") / 2
        let y = try frame.number("pixelHeight") * 4 / 5
        func verify(_ state: UInt8) throws {
          Thread.sleep(forTimeInterval: 0.15)
          try commands.fileHandleForWriting.write(contentsOf: Data([7]))
          try expectEvent(state)
          XCTAssertEqual(NSWorkspace.shared.frontmostApplication, front)
          XCTAssertEqual(try WindowSpace.currentDisplays(), spaces)
        }
        // Simulate a slow inference after consuming the screenshot.
        desktop.evidence.evictExpired(grant: 1, epoch: 1, now: .now + .seconds(35))
        try desktop.perform("click", ["windowId": id, "x": x, "y": y])
        try verify(7)
        try desktop.perform("screenshot", ["windowId": id], tool: "verify-focus")
        try desktop.perform("typeText", ["text": "跨Space!"])
        try verify(8)
        try desktop.perform("pressKey", ["key": "Backspace"])
        try verify(9)
      }
    }

    // Local AppKit windows and real WindowServer rows, without remote AX or activation.
    func testLocalPlacementAfterOrderOutAndOverlap() throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_PLACEMENT_LAB"] == "1")
      try MainActor.assumeIsolated {
        let app = NSApplication.shared
        let front = try XCTUnwrap(NSWorkspace.shared.frontmostApplication)
        let key = app.keyWindow
        func make(_ x: CGFloat) -> NSWindow {
          let window = NSWindow(contentRect: CGRect(x: x, y: 100, width: 220, height: 100),
            styleMask: .titled, backing: .buffered, defer: false)
          window.isReleasedWhenClosed = false
          window.animationBehavior = .none
          window.title = "Document"
          window.orderBack(nil)
          return window
        }
        let a = make(40), b = make(100)
        defer { a.close(); b.close() }
        func bounds(_ window: NSWindow) -> CGRect {
          var rect = window.frame
          rect.origin.y = CGDisplayBounds(CGMainDisplayID()).maxY - rect.maxY
          return rect
        }
        func sample(_ expected: (WindowPlacement) -> Bool) throws -> WindowPlacement {
          try WindowRecovery.landing(check: {
            try demand(NSWorkspace.shared.frontmostApplication == front && app.keyWindow === key)
          }, read: {
            guard let scene = try? WindowLayer.current(includingOffscreenFor: getpid()) else { return nil }
            let layers = scene.filter { $0.pid == getpid() }
            let rect = bounds(a)
            let p = WindowPlacement(hidden: false, minimized: false, pid: getpid(),
              bounds: rect, index: 0, peers: [rect, bounds(b)], layers: layers,
              singleDisplay: PointerDisplay(rect) != nil)
            return expected(p) ? p : nil
          }, pause: { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05)) })
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
        a.order(.below, relativeTo: b.windowNumber)
        let initial = try sample { $0.state == "occluded" }
        XCTAssertEqual(initial.id, CGWindowID(a.windowNumber))
        b.setFrameOrigin(a.frame.origin)
        XCTAssertNil(try sample { $0.state == "unknown" }.id)
        b.setFrameOrigin(NSPoint(x: 300, y: 100))
        a.orderOut(nil)
        XCTAssertNil(try sample { $0.state == "unknown" }.id)
        a.orderBack(nil)
        let restored = try sample { $0.state == "visible" }
        XCTAssertEqual(restored.id, CGWindowID(a.windowNumber))
        XCTAssertNotEqual(restored.id, CGWindowID(b.windowNumber))
        XCTAssertTrue(a.isOnActiveSpace)
      }
    }

    func testSameWindowAfterNavigationAndFailedEnumeration() throws {
      try withWindowLab { process, commands, expectEvent in
        let access = SessionFence(windowActivity: WindowActivity())
        try access.open("lab", 1)
        let desktop = try Desktop(process: process, ownedSample: false, access: access,
          model: true, authorizedDesktop: true)
        func list() throws -> Object {
          try XCTUnwrap(desktop.listWindows(baseline: ref(), deadline: .now + .seconds(3), check: {}).first)
        }
        let initial = try list()
        let id = try initial.string("windowId")
        let original = desktop.windowStore
        let offscreen = WindowLayer(id: UInt32.max, pid: process.pid,
          bounds: CGRect(x: 0, y: 0, width: 120, height: 90), layer: 0, alpha: 1, onScreen: false)
        for title in ["", "Parked"] {
          var mixed = original
          try mixed.supplement([(offscreen, title)], pid: process.pid, app: "Lab")
          XCTAssertEqual(mixed.published.count, original.published.count + 1)
          XCTAssertNotNil(try mixed.readable(id))
          XCTAssertNotNil(mixed.snapshot?.rows[id])
        }
        func readRepeatedly() throws {
          for _ in 0..<20 {
            try access.heartbeat()
            XCTAssertEqual(try list().string("windowId"), id)
            XCTAssertEqual(try desktop.perform("getState", ["windowId": id]).string("windowId"), id)
          }
        }
        try readRepeatedly()
        let old = try desktop.perform("getState", ["windowId": id]).string("snapshotId")
        try commands.fileHandleForWriting.write(contentsOf: Data([6]))
        try expectEvent(6)
        let next = try desktop.perform("getState", ["windowId": id])
        XCTAssertNotEqual(try next.string("snapshotId"), old)
        let row = try XCTUnwrap((next["windows"] as? [Object])?.first)
        XCTAssertEqual(try row.string("title"), "AGHWindowLab · Next")
        XCTAssertEqual(try row.string("windowId"), id)
        try readRepeatedly()
        try commands.fileHandleForWriting.write(contentsOf: Data([6]))
        try expectEvent(6)
        XCTAssertEqual(try list().string("windowId"), id)
        XCTAssertNil(desktop.observations[id])
        _ = try desktop.perform("getState", ["windowId": id])
        XCTAssertThrowsError(try desktop.listWindows(baseline: ref(), deadline: .now, check: {}))
        XCTAssertNil(desktop.observations[id])
        XCTAssertNil(desktop.windowSnapshot)
        XCTAssertNil(desktop.windows[id])
        XCTAssertThrowsError(try desktop.windowOperation("activate", target: id))
        XCTAssertEqual(try desktop.perform("getState", ["windowId": id]).string("windowId"), id)
        let after = try XCTUnwrap(desktop.windowSnapshot?.id)
        let wait: Object = ["after": after, "condition": "windows", "timeoutMs": 100]
        XCTAssertEqual(try desktop.perform("wait", wait)["timedOut"] as? Bool, true)
        XCTAssertNil(desktop.observations[id])
        XCTAssertEqual(try list().string("windowId"), id)
      }
    }

    func testSingleLeaseWaitSeesExternalTreeChange() throws {
      try withWindowLab { process, commands, expectEvent in
        var count = 0
        let access = SessionFence(activity: { count })
        try access.open("lab", 1)
        let desktop = try Desktop(process: process, ownedSample: false, access: access,
          model: true, authorizedDesktop: true)
        let rows = try desktop.listWindows(baseline: "list", deadline: .now + .seconds(3), check: {})
        let id = try XCTUnwrap(rows.first).string("windowId")
        let capture: Object = ["windowId": id]
        let snapshot = try desktop.perform("getState", capture).string("snapshotId")
        let wait: Object = ["windowId": id, "after": snapshot, "condition": "tree", "timeoutMs": 1500]
        try commands.fileHandleForWriting.write(contentsOf: Data([2]))
        try expectEvent(4)
        let data = try desktop.perform("wait", wait)
        XCTAssertEqual(data["changed"] as? Bool, true)
        XCTAssertEqual(data["matched"] as? Bool, true)
        XCTAssertEqual(data["timedOut"] as? Bool, false)
        XCTAssertThrowsError(try desktop.perform("wait", wait))
        count += 2
        try desktop.perform("getState", capture)
        XCTAssertThrowsError(try access.requireControl())
        XCTAssertThrowsError(try desktop.perform("activate", [:]))
      }
    }

    func testStateWaitCanSeeAnAlreadyMinimizedLabWindow() throws {
      try withWindowLab { process, commands, expectEvent in
        let access = SessionFence()
        try access.open("lab", 1)
        let desktop = try Desktop(process: process, ownedSample: false, access: access,
          model: true, authorizedDesktop: true)
        let rows = try desktop.listWindows(baseline: "list", deadline: .now + .seconds(3), check: {})
        let id = try XCTUnwrap(rows.first).string("windowId")
        try commands.fileHandleForWriting.write(contentsOf: Data([1]))
        try expectEvent(2)
        let wait: Object = ["windowId": id, "after": "list", "condition": "state", "timeoutMs": 1500]
        XCTAssertEqual(try desktop.perform("wait", wait)["matched"] as? Bool, true)
        XCTAssertThrowsError(try desktop.perform("wait", wait))
        XCTAssertThrowsError(try desktop.windowOperation("show", target: id))
      }
    }

    func testAppKitWindowRestoresOnceAfterMinimization() throws {
      try withWindowLab(background: true) { process, commands, expectEvent in
        let access = SessionFence()
        try access.open("lab", 1)
        let desktop = try Desktop(process: process, ownedSample: false, access: access,
          authorizedDesktop: true)
        func list() throws -> [String] {
          try desktop.listWindows(baseline: ref(), deadline: .now + .seconds(3), check: {})
            .map { try $0.string("windowId") }
        }
        // The caller has only an app handle. Showing an already visible
        // background window needs no prior list and must leave focus alone.
        let front = NSWorkspace.shared.frontmostApplication
        XCTAssertThrowsError(try desktop.perform("show", ["windowId": ref()]))
        XCTAssertNil(desktop.windowSnapshot)
        let shown = try desktop.perform("show", [:])
        XCTAssertEqual(shown["dispatched"] as? Bool, false)
        XCTAssertEqual(shown["foregroundChanged"] as? Bool, false)
        XCTAssertEqual(NSWorkspace.shared.frontmostApplication, front)
        let original = try XCTUnwrap(list().first)
        XCTAssertNil(desktop.publishedWindows.first?["metadataOnly"])
        XCTAssertEqual(try shown.string("windowId"), original)
        XCTAssertEqual(try desktop.perform("show", ["windowId": original])["dispatched"] as? Bool, false)
        try commands.fileHandleForWriting.write(contentsOf: Data([1]))
        try expectEvent(2)
        let target = try XCTUnwrap(list().first)
        XCTAssertNotEqual(original, target)
        XCTAssertThrowsError(try desktop.windowOperation("show", target: original))
        let foreground = try XCTUnwrap(NSWorkspace.shared.frontmostApplication)
        let operation = try desktop.windowOperation("show", target: target)
        XCTAssertEqual(operation, .restore)
        let result = try desktop.perform("show", ["windowId": target])
        XCTAssertEqual(result["dispatched"] as? Bool, true)
        XCTAssertEqual(result["foregroundChanged"] as? Bool, false)
        try expectEvent(3)
        XCTAssertEqual(NSWorkspace.shared.frontmostApplication, foreground)
        XCTAssertThrowsError(try desktop.windowOperation("show", target: target))
        let fresh = try XCTUnwrap(list().first)
        XCTAssertNotEqual(fresh, target)
        try commands.fileHandleForWriting.write(contentsOf: Data([2]))
        try expectEvent(4)
        let pair = try list()
        XCTAssertEqual(pair.count, 2)
        for id in pair { XCTAssertThrowsError(try desktop.windowOperation("activate", target: id)) }
        try commands.fileHandleForWriting.write(contentsOf: Data([3]))
        try expectEvent(5)
        XCTAssertThrowsError(try desktop.windowOperation("show", target: fresh))
      }
    }
  }
#endif

extension WindowDiscoveryTests {
  func testReopenCannotInjectAnotherInstance() {
    XCTAssertNoThrow(try signedCall("show", ["appHandle": "current"]))
    XCTAssertThrowsError(try signedCall("show", ["appHandle": "current", "instance": "other"]))
  }

  func testWindowInventoryMustAgreeWithinOneCompleteSample() throws {
    let rect = CGRect(x: 10, y: 20, width: 340, height: 220)
    let final = WindowLayer(id: 7, pid: 1, bounds: rect, layer: 0, alpha: 1)
    let opening = WindowLayer(id: 7, pid: 1, bounds: rect, layer: 0, alpha: 0.8)
    var changing = true
    let rows = try WindowLayer.consistent(pid: 1, check: {}) {
      defer { changing = false }
      return ([changing ? opening : final], [final])
    }
    XCTAssertEqual(rows, [final])
    let peer = WindowLayer(id: 8, pid: 1, bounds: rect, layer: 0, alpha: 1)
    XCTAssertThrowsError(try WindowLayer.consistent(pid: 1, retries: 0, check: {}) {
      ([final, peer], [final, final])
    })
    XCTAssertThrowsError(try WindowLayer.consistent(pid: 1, retries: 0, check: {}) {
      ([final, final], [final, final])
    })
    XCTAssertEqual(try WindowLayer.consistent(pid: 1, retries: 0, check: {}) {
      ([final, peer], [peer, final])
    }, [peer, final])
    let foreign = WindowLayer(id: 7, pid: 2, bounds: rect, layer: 0, alpha: 1)
    var parked = final
    parked.onScreen = false
    for (all, ordered) in [([final, parked], [final]), ([parked], [foreign]), ([final], [foreign, final])] {
      XCTAssertThrowsError(try WindowLayer.consistent(pid: 1, retries: 0, check: {}) { (all, ordered) })
    }
    XCTAssertThrowsError(try WindowLayer.consistent(pid: 1, check: {}) { ([opening], [final]) })
    changing = true
    XCTAssertThrowsError(try WindowLayer.consistent(pid: 1, check: {
      if !changing { throw CancellationError() }
    }) {
      changing = false
      return ([opening], [final])
    }) { XCTAssertTrue($0 is CancellationError) }
  }

  func testHiddenMinimizedAndAmbiguousSpaceNeverProveScreenIdentity() {
    let rect = CGRect(x: 10, y: 20, width: 340, height: 220)
    let window = WindowLayer(id: 7, pid: 1, bounds: rect, layer: 0, alpha: 1)
    let other = WindowLayer(id: 8, pid: 2, bounds: rect, layer: 0, alpha: 1)
    func place(
      hidden: Bool = false, minimized: Bool = false, peers: [CGRect?]? = nil,
      layers: [WindowLayer]? = nil
    ) -> WindowPlacement {
      WindowPlacement(
        hidden: hidden, minimized: minimized, pid: 1, bounds: rect, index: 0,
        peers: peers ?? [rect], layers: layers ?? [window])
    }
    XCTAssertEqual(place().id, 7)
    XCTAssertEqual(place(layers: [other, window]).state, "occluded")
    let covered = place(layers: [other, window])
    let local = WindowSpace(current: true, orderedIn: true)
    XCTAssertTrue(local.satisfiesShow(listed: place(), current: covered, stageManager: false))
    XCTAssertTrue(local.satisfiesShow(listed: covered, current: place(), stageManager: false))
    XCTAssertFalse(local.satisfiesShow(listed: place(), current: covered, stageManager: true))
    XCTAssertFalse(local.satisfiesShow(listed: place(), current: place(hidden: true), stageManager: false))
    XCTAssertFalse(local.satisfiesShow(listed: place(), current: place(minimized: true), stageManager: false))
    for facts in [WindowSpace(current: nil, orderedIn: true), WindowSpace(current: true, orderedIn: nil),
                  WindowSpace(current: false, orderedIn: true), WindowSpace(current: true, orderedIn: false)] {
      XCTAssertFalse(facts.satisfiesShow(listed: place(), current: covered, stageManager: false))
    }
    XCTAssertEqual(place(hidden: true).state, "hidden")
    XCTAssertEqual(place(minimized: true).state, "minimized")
    var parked = WindowLayer(id: 12, pid: 1, bounds: rect, layer: 0, alpha: 1)
    parked.onScreen = false
    func onScreen(_ layers: [WindowLayer], minimized: Bool = false) -> Bool {
      WindowDiscovery.isOnScreen(pid: 1, bounds: rect, peers: [rect], layers: layers,
        hidden: false, minimized: minimized)
    }
    XCTAssertTrue(onScreen([other, window]))
    let adjacent = WindowLayer(id: 8, pid: 1, bounds: rect, layer: 0, alpha: 1)
    for candidate in [window, adjacent] {
      XCTAssertEqual(WindowDiscovery.isOnScreen(pid: 1, bounds: rect, peers: [rect],
        layers: [candidate], hidden: false, minimized: false, expected: 7), candidate.id == 7)
    }
    let moved = rect.offsetBy(dx: 60, dy: 0)
    XCTAssertFalse(WindowDiscovery.displayed(.bound(window), id: 7, bounds: moved,
      space: local, stageManager: false))
    XCTAssertFalse(WindowDiscovery.isOnScreen(pid: 1, bounds: moved, peers: [moved],
      layers: [window], hidden: false, minimized: false, expected: 7))
    XCTAssertFalse(onScreen([window], minimized: true))
    XCTAssertFalse(onScreen([parked]))
    XCTAssertFalse(onScreen([other]))
    XCTAssertFalse(onScreen([window, parked]))
    var behind = other
    behind.onScreen = false
    XCTAssertEqual(place(layers: [behind, window]).state, "visible")
    XCTAssertNoThrow(try WindowLayer.checkSingle([window, other], pid: 1, bounds: rect, id: 7))
    XCTAssertThrowsError(try WindowLayer.checkSingle([parked], pid: 1, bounds: rect, id: 7))
    XCTAssertThrowsError(try WindowLayer.checkSingle([window, parked], pid: 1, bounds: rect, id: nil))
    XCTAssertTrue(WindowLayer.hasDocument([parked], pid: 1))
    XCTAssertFalse(WindowLayer.hasDocument([parked], pid: 2))
    XCTAssertThrowsError(try WindowRecovery.select(hidden: false, active: false,
      windowCount: 0, exact: false, minimized: false, hasWindowLayer: true))
    let reused = WindowLayer(id: 7, pid: 2, bounds: rect, layer: 0, alpha: 1)
    XCTAssertFalse(onScreen([window, reused]))
    XCTAssertFalse(onScreen([WindowLayer(id: 0, pid: 1, bounds: rect, layer: 0, alpha: 1)]))
    XCTAssertFalse(WindowDiscovery.isOnScreen(pid: 1, bounds: rect, peers: [rect, nil],
      layers: [window], hidden: false, minimized: false))
    XCTAssertEqual(place(layers: [window, other]).state, "visible")
    for unknown in [
      WindowPlacement(hidden: false, minimized: false, pid: 1, bounds: rect, index: 0,
        peers: [rect], layers: [window], singleDisplay: false),
      place(layers: [parked]), place(layers: [window, parked]),
      place(peers: [rect, .zero]), place(layers: [window, reused]),
      place(peers: [rect, nil]), place(peers: [rect, rect]), place(layers: [other]),
      place(layers: [window, window]), place(layers: []),
    ] {
      XCTAssertNil(unknown.id)
      XCTAssertEqual(unknown.state, "unknown")
    }
  }

  func testRecoveryCannotSubstituteInstanceOrExposeHiddenSiblings() throws {
    func route(_ hidden: Bool, _ count: Int, _ exact: Bool, _ minimized: Bool = false) throws
      -> WindowRecovery
    {
      try WindowRecovery.select(
        hidden: hidden, active: false, windowCount: count, exact: exact, minimized: minimized,
        hasWindowLayer: false)
    }
    XCTAssertEqual(try route(false, 0, false), .reopen)
    XCTAssertEqual(try route(true, 1, true), .unhide)
    XCTAssertThrowsError(try route(false, 0, true))
    XCTAssertThrowsError(try route(true, 1, true, true))
    XCTAssertThrowsError(try route(true, 2, true))
    XCTAssertThrowsError(try route(true, 1, false))
    XCTAssertThrowsError(try route(false, 1, false))
  }

  func testReopenOnlyRepeatsReadsAndReturnsTheNewIdentity() throws {
    var sends = 0
    var windows: [String?] = [nil, nil, "fresh", "fresh"]
    var retired = false
    let attempt = WindowAttempt()
    let result = try WindowRecovery.once(
      attempt: attempt, check: {}, invalidate: { retired = true },
      send: { sends += 1 }, read: { windows.removeFirst() }, pause: {})
    XCTAssertEqual(result, "fresh")
    var frames = ["1:opening", "1:visible", "1:visible"]
    let final = try WindowRecovery.landing(check: {}, sameTarget: { $0.first == $1.first },
      read: { frames.removeFirst() }, pause: {})
    XCTAssertEqual(final, "1:visible")
    XCTAssertTrue(frames.isEmpty)
    XCTAssertEqual(attempt.dispatched, true)
    XCTAssertTrue(retired)
    XCTAssertEqual(sends, 1)
  }

  func testReopenDoesNotAcceptOneTransientLanding() throws {
    var sent = 0
    var samples: [String?] = ["opening", nil, "replacement", "replacement"]
    let attempt = WindowAttempt()
    XCTAssertThrowsError(try WindowRecovery.once(
      attempt: attempt, check: {}, invalidate: {}, send: { sent += 1 },
      read: { samples.isEmpty ? nil : samples.removeFirst() }, pause: {}))
    XCTAssertEqual(sent, 1)
    XCTAssertNil(attempt.onCurrentSpace)
    var now = ContinuousClock.now
    XCTAssertThrowsError(try WindowRecovery.landing(check: {}, read: {
      now += .milliseconds(500)
      return "same"
    }, pause: {}, now: { now }))
    var revoked = false
    XCTAssertThrowsError(try WindowRecovery.landing(
      check: { if revoked { throw AXPermissionDenied() } },
      read: { "same" }, pause: { revoked = true }
    )) { XCTAssertTrue($0 is AXPermissionDenied) }
  }

  func testLostReopenOrUnverifiedLandingInvalidatesExactlyOnce() throws {
    for lost in [true, false] {
      let attempt = WindowAttempt()
      var sends = 0
      var retired = 0
      let execute = {
        try WindowRecovery.once(
          attempt: attempt, check: {}, invalidate: { retired += 1 },
          send: { sends += 1; if lost { throw Refusal.unconfirmed } },
          read: { () -> String? in nil }, pause: {})
      }
      XCTAssertThrowsError(try execute())
      XCTAssertThrowsError(try execute())
      XCTAssertEqual(attempt.dispatched, lost ? nil : true)
      XCTAssertNil(attempt.onCurrentSpace)
      XCTAssertEqual(sends, 1)
      XCTAssertEqual(retired, 1)
    }
  }

  func testReopenStopsForUserInputBeforeOrAfterDispatch() throws {
    for before in [true, false] {
      var input = 0
      let fence = SessionFence(activity: { input })
      try fence.open("lab", 1)
      try fence.observeActivity(0)
      let attempt = WindowAttempt()
      var retired = false
      var sent = false
      XCTAssertThrowsError(try fence.dispatch("lab", epoch: 1, action: "open", activity: 0) {
        if before { input += 1 }
        return try WindowRecovery.once(
          attempt: attempt,
          check: { try fence.checkDispatch("lab", epoch: 1, action: "open", activity: 0) },
          invalidate: { retired = true }, send: { sent = true; input += 1 },
          read: { XCTFail("No read after takeover"); return "new" })
      }) { XCTAssertTrue($0 is UserBusy) }
      XCTAssertEqual(sent, !before)
      XCTAssertEqual(retired, sent)
      XCTAssertThrowsError(try fence.requireControl())
    }
  }
}
