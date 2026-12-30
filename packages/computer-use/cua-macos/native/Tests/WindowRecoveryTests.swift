import AppKit
import CryptoKit
import XCTest

@testable import CUAFeatures

final class WindowRecoveryTests: XCTestCase {
  func testBackgroundRestoreUnavailableIsAPreDispatchRefusal() {
    XCTAssertEqual(
      DiagnosticSession.failureCode(BackgroundRestoreUnavailable()),
      "BACKGROUND_RESTORE_UNAVAILABLE"
    )
    let error = NSError(domain: "SCStreamErrorDomain", code: -3801)
    let capture = CaptureProviderFailure(.image, error)
    XCTAssertEqual(capture.domain, error.domain)
    XCTAssertEqual(capture.code, error.code)
    XCTAssertEqual(DiagnosticSession.failureCode(capture), "CAPTURE_FAILED")
    XCTAssertEqual(DiagnosticSession.failureCode(CaptureProviderFailure(.enumeration, error)),
      "CAPTURE_ENUMERATION_FAILED")
    XCTAssertEqual(DiagnosticSession.failureCode(CaptureEncodingFailure()), "ENCODE_FAILED")
    XCTAssertEqual(DiagnosticSession.failureCode(CaptureTimeout()), "TIMEOUT")
    XCTAssertEqual(DiagnosticSession.failureCode(CaptureBusy()), "RESOURCE_BUSY")
    XCTAssertEqual(DiagnosticSession.failureCode(WindowUnavailable()), "WINDOW_UNAVAILABLE")
    XCTAssertEqual(DiagnosticSession.failureCode(WindowChanged()), "WINDOW_CHANGED")
    XCTAssertEqual(DiagnosticSession.failureCode(SnapshotStale()), "STALE_SNAPSHOT")
  }

  private typealias Sample = ShowSample<Int, Int>
  private typealias Reviews = ShowPreflights<Int, Int>

  private func pair(_ now: ContinuousClock.Instant, receiver: Int = 9) -> Sample {
    var rows = [String: Sample.Row]()
    for (token, element) in [("a", 8), ("b", 9)] {
      let id = CGWindowID(element)
      rows[token] = .init(
        binding: .init(pid: 71, launched: 42, element: element, number: id), catalogID: id,
        state: .init(bounds: CGRect(x: element, y: 0, width: 300, height: 200), visibility: "visible"),
        focus: .init(active: false, receiver: element == receiver), readOnly: false)
    }
    return Sample(id: "review", instance: "app", expires: now + .seconds(15),
      rows: rows, published: ["a", "b"], complete: true, active: false, activity: 0,
      context: .init(front: 4, receiver: receiver, spaces: ["display": 1]))
  }

  func testSignedShowBindsTheOriginalFocusedTwinAcrossRelisting() throws {
    let now = ContinuousClock.now
    let request = ["appHandle": "app"]
    let read = try signedCall("listWindows", request, tool: "review")
    let show = try signedCall("show", request, tool: "review")
    var reviews = Reviews()
    let original = pair(now)
    reviews.record(read, lease: "lab", sample: original)
    let review = try XCTUnwrap(reviews.take(show, lease: "lab"))
    var fresh = original
    fresh.published.reverse()
    fresh.expires += .seconds(5)
    let fence = SessionFence(activity: { 0 })
    try fence.open("lab", 1)
    let target = try review.verify(fresh, now: now)
    XCTAssertEqual(target, "b")
    let plan = WindowCommand(lease: "lab", operation: show.operation, action: "show", target: target,
      epoch: 1, mechanism: .satisfied, deadline: now + .seconds(2))
    let attempt = try plan.run(access: fence, activity: 0, resolve: {
      XCTAssertEqual(try review.verify(fresh, now: now), target)
      return .satisfied
    }) { _ in XCTFail("A displayed twin needs no input") }
    XCTAssertEqual(attempt.dispatched, false)
    XCTAssertThrowsError(try review.verify(pair(now, receiver: 8), now: now))
    XCTAssertThrowsError(try review.verify(fresh, now: original.expires))
    XCTAssertThrowsError(try reviews.take(show, lease: "lab"))
  }

  func testMultiWindowShowCannotFallBackAfterReplacementOrScopeLoss() throws {
    let now = ContinuousClock.now
    let app = ["appHandle": "app"]
    let list = try signedCall("listWindows", app, tool: "review")
    let show = try signedCall("show", app, tool: "review")
    let explicit = try signedCall("show", ["appHandle": "app", "windowId": "a"], tool: "review")
    var reviews = Reviews()
    XCTAssertNil(try reviews.take(show, lease: "lab"))
    // Queue admission, grant verification or reply validation can fail
    // outside Desktop.operate. None may leave this sample consumable.
    reviews.record(list, lease: "lab", sample: pair(now))
    reviews.retire()
    XCTAssertThrowsError(try reviews.take(show, lease: "lab"))
    reviews.record(list, lease: "lab", sample: pair(now))
    XCTAssertThrowsError(try reviews.take(show, lease: "lab"))
    for other in [try signedCall("getApp", ["selector": "selected"]), explicit,
      try signedCall("listWindows", app, tool: "replacement")] {
      reviews = Reviews()
      reviews.record(list, lease: "lab", sample: pair(now))
      XCTAssertNil(try reviews.take(other, lease: "lab"))
      XCTAssertThrowsError(try reviews.take(show, lease: "lab"))
      reviews.record(list, lease: "lab", sample: pair(now))
      XCTAssertThrowsError(try reviews.take(show, lease: "lab"))
    }
    // A valid independent signature for the same tool use under a new grant.
    let key = SymmetricKey(size: .bits256)
    let operation = ref()
    let body = #"{"method":"show","params":{"appHandle":"app"}}"#
    let fields = ["agh-method-v2", "client", "test", "lab", operation, "review", "2", "1", sha(Data(body.utf8))]
    let permit = HMAC<SHA256>.authenticationCode(for: Data(fields.joined(separator: "\u{0}").utf8), using: key)
    let otherGrant = try MethodCall(["request": body, "operationId": operation, "toolUseId": "review",
      "grantRevision": 2, "cancelEpoch": 1, "permit": Data(permit).base64EncodedString()],
      connection: "test", lease: "lab", key: key)
    for (call, lease) in [
      (otherGrant, "lab"),
      (try signedCall("show", app, tool: "other"), "lab"),
      (try signedCall("show", app, epoch: 2, tool: "review"), "lab"),
      (try signedCall("show", ["appHandle": "other"], tool: "review"), "lab"),
      (try signedCall("show", app, operation: list.operation, tool: "review"), "lab"),
      (try signedCall("show", app, lease: "other", tool: "review"), "other"),
    ] {
      reviews = Reviews()
      reviews.record(list, lease: "lab", sample: pair(now))
      XCTAssertThrowsError(try reviews.take(call, lease: lease))
      XCTAssertThrowsError(try reviews.take(show, lease: "lab"))
    }
    reviews = Reviews()
    reviews.record(list, lease: "lab", sample: nil)
    XCTAssertThrowsError(try reviews.take(show, lease: "lab"))
  }

  func testShowRechecksLivePeersAfterAdmissionWithoutChoosingByOrderOrTitle() throws {
    let now = ContinuousClock.now
    let sample = pair(now)
    let a = WindowLayer(id: 8, pid: 71, bounds: try XCTUnwrap(sample.rows["a"]?.state.bounds), layer: 0, alpha: 1)
    let b = WindowLayer(id: 9, pid: 71, bounds: try XCTUnwrap(sample.rows["b"]?.state.bounds), layer: 0, alpha: 1)
    let panel = WindowLayer(id: 10, pid: 71, bounds: a.bounds, layer: 3, alpha: 1)
    func check(_ windows: [Int], _ layers: [WindowLayer], focus: Int = 9, extra: [Int] = []) throws {
      let roots = AXRootSources(appChildren: windows + extra, windows: windows, focused: focus)
      try sample.checkMembers(roots, catalog: layers.map { ($0, "Draft") },
        role: { $0 == 11 ? kAXSheetRole : kAXWindowRole },
        space: { _ in .init(current: true, orderedIn: true) })
    }
    try check([9, 8], [a, b])
    try check([8, 9], [b, a])
    XCTAssertThrowsError(try check([8, 9], [a, b], focus: 8))
    XCTAssertThrowsError(try check([8, 9], [a, b], extra: [10]))
    XCTAssertThrowsError(try check([8, 9], [a, b], extra: [11]))
    XCTAssertThrowsError(try check([9], [b]))
    XCTAssertThrowsError(try check([8, 9, 9], [a, b]))
    XCTAssertThrowsError(try check([8, 9], [a, b, panel]))
    XCTAssertThrowsError(try check([8, 9], [a]))
    let fence = SessionFence(activity: { 0 })
    try fence.open("lab", 1)
    let plan = WindowCommand(lease: "lab", operation: "show", action: "show", target: "b",
      epoch: 1, mechanism: .restore, deadline: now + .seconds(2))
    XCTAssertThrowsError(try plan.run(access: fence, activity: 0, resolve: {
      try check([8, 9], [a, b], focus: 8)
      return .restore
    }) { _ in XCTFail("Focus moved during admission") })
  }

  func testMultiWindowShowRejectsPartialStaleAndReadOnlyCandidates() throws {
    let now = ContinuousClock.now
    let app = ["appHandle": "app"]
    let read = try signedCall("listWindows", app, tool: "review")
    let show = try signedCall("show", app, tool: "review")
    let original = pair(now)
    var reviews = Reviews()
    reviews.record(read, lease: "lab", sample: original)
    let review = try XCTUnwrap(reviews.take(show, lease: "lab"))
    let changes: [(inout Sample) -> Void] = [
      { $0.id = "unrelated" }, { $0.instance = "other" }, { $0.expires = now },
      { $0.activity += 1 }, { $0.active = true }, { $0.complete = false },
      { $0.rows["a"]?.readOnly = true }, { $0.rows["b"]?.readOnly = true },
      { $0.rows["a"]?.focus = nil }, { $0.rows["a"]?.focus = .init(active: false, receiver: true) },
      { $0.published.append("panel") }, { $0.published = ["b", "b"] },
      { $0.rows.removeValue(forKey: "a"); $0.published = ["b"] },
      { $0.rows.removeAll(); $0.published = [] },
      { $0.rows["b"]?.binding = .init(pid: 71, launched: 43, element: 9, number: 9) },
      { $0.rows["a"]?.binding = .init(pid: 72, launched: 42, element: 8, number: 8) },
      { $0.rows["b"]?.binding = .init(pid: 71, launched: 42, element: 10, number: 9) },
      { $0.rows["b"]?.catalogID = 8 },
      { $0.context = .init(front: 5, receiver: 9, spaces: ["display": 1]) },
      { $0.context = .init(front: 4, receiver: 9, spaces: ["display": 2]) },
      { $0.context = .init(front: 4, receiver: 8, spaces: ["display": 1]) },
    ]
    for (index, change) in changes.enumerated() {
      var invalid = original
      change(&invalid)
      XCTAssertThrowsError(try review.verify(invalid, now: now), "case \(index)")
    }
    let activity = WindowActivity()
    activity.publish(["a": .init(pid: 71, id: 8), "b": .init(pid: 71, id: 9)])
    XCTAssertEqual(try review.verify(original, events: activity, now: now), "b")
    XCTAssertFalse(activity.record(pid: 71, id: 8))
    XCTAssertEqual(activity.count, original.activity)
    XCTAssertThrowsError(try review.verify(original, events: activity, now: now))
  }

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

  func testApplicationShowRequiresAReviewForMultipleWindows() throws {
    let candidates = ["a": 8, "b": 9]
    let current = ShowContext(front: 4, receiver: 9, spaces: ["display": 1])
    XCTAssertThrowsError(try current.target(in: candidates, reviewed: nil))
    XCTAssertThrowsError(try current.target(in: candidates, reviewed: "a"))
    XCTAssertEqual(try current.target(in: candidates, reviewed: "b"), "b")
    XCTAssertThrowsError(try current.target(in: ["b": 9], reviewed: "b"))
    XCTAssertEqual(try current.target(in: ["b": 9], reviewed: nil), "b")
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
    XCTAssertEqual(result.dispatched, true)
    XCTAssertEqual(sends, 1)
    XCTAssertNotEqual(prior, activity.selection)
  }

  func testUnknownSpaceAndRecycledWindowNumberCannotAuthorizeShow() throws {
    let explicit: Object = ["appHandle": "app", "windowId": "original"]
    let request = try signedCall("show", explicit)
    XCTAssertThrowsError(try ShowPreflightStale.inspect(request) { throw Refusal.stale }) { error in
      let fields = DiagnosticSession.failureFields(error, method: "operate") { request }
      XCTAssertEqual(fields["code"] as? String, "STALE_TARGET")
      XCTAssertEqual(fields["detail"] as? String, "SHOW_PREFLIGHT_STALE")
      XCTAssertNil(DiagnosticSession.failureFields(error, method: "open") { request }["detail"])
      XCTAssertNil(DiagnosticSession.failureFields(error, method: "operate") {
        try signedCall("show", explicit)
      }["detail"])
      XCTAssertNil(DiagnosticSession.failureFields(error, method: "operate") {
        try signedCall("show", ["appHandle": "app", "windowId": "other"], operation: request.operation)
      }["detail"])
    }
    for cause in [Refusal.stale, .unconfirmed, .cleanupFailed] {
      XCTAssertNil(DiagnosticSession.failureFields(cause, method: "operate") { request }["detail"])
    }
    for method in ["activate", "show"] {
      let app = try signedCall(method, ["appHandle": "app"])
      XCTAssertThrowsError(try ShowPreflightStale.inspect(app) { throw Refusal.stale }) { error in
        XCTAssertFalse(error is ShowPreflightStale)
      }
    }
    XCTAssertEqual(DiagnosticSession.failureCode(WindowRecovery.AutomationRequired()), "PERMISSION_REQUIRED")
    // Zero is a placeholder in the SPI. An entirely empty result is unknown.
    XCTAssertEqual(WindowSpace.membership([0, 7], displaySpace: 7), true)
    XCTAssertEqual(WindowSpace.membership([9, 0], displaySpace: 7), false)
    XCTAssertNil(WindowSpace.membership([0, 0], displaySpace: 7))
    XCTAssertEqual(WindowSpace.remoteSpaces([9, 0, 8], displaySpace: 7), [8, 9])
    XCTAssertNil(WindowSpace.remoteSpaces([9, 7], displaySpace: 7))
    XCTAssertNil(WindowSpace.remoteSpaces([9, 0.5], displaySpace: 7))
    XCTAssertNil(WindowSpace.remoteSpaces([9], displaySpace: nil))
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
    XCTAssertFalse(WindowSpace.detached(own) { _ in (false, [], 7) })
    for facts: (Bool?, [NSNumber]?, UInt64?) in [
      (nil, [], 7), (false, nil, 7), (false, [], nil), (true, [], 7),
      (false, [0], 7), (false, [7], 7), (false, [9], 7)
    ] {
      XCTAssertFalse(WindowSpace.detached(parked) { _ in facts })
    }
    XCTAssertEqual(WindowSpace.detached(parked) { _ in (false, [], 7) }, !WindowSpace.stageManager)
    let local = WindowSpace(current: true, orderedIn: false)
    func allowed(_ binding: WindowLayer.Association, _ space: WindowSpace, stage: Bool = false) -> Bool {
      space.permitsRecovery(binding, id: 7, bounds: rect, stageManager: stage)
    }
    let remote = WindowSpace(current: false, orderedIn: false)
    func restore(_ space: WindowSpace, number: CGWindowID? = 7, stage: Bool = false,
      binding: WindowLayer.Association? = nil) -> WindowOperation? {
      space.restoreOperation(binding ?? .bound(parked), id: 7, bounds: rect, number: number,
        stageManager: stage)
    }
    XCTAssertEqual(restore(local), .restore)
    XCTAssertEqual(restore(remote), .restoreElsewhere)
    XCTAssertNil(restore(remote, number: nil))
    XCTAssertNil(restore(remote, number: 8))
    XCTAssertNil(restore(remote, stage: true))
    XCTAssertNil(restore(remote, binding: .presentation(7)))
    XCTAssertNil(restore(remote, binding: .bound(own)))
    XCTAssertNil(restore(WindowSpace(current: nil, orderedIn: false)))
    XCTAssertNil(restore(WindowSpace(current: false, orderedIn: nil)))
    XCTAssertNil(restore(WindowSpace(current: false, orderedIn: true)))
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
    var approved = start
    XCTAssertThrowsError(try approved.acceptReopenFront(7, target: 5))
    try approved.acceptReopenFront(5, target: 5)
    var first: Int?
    try approved.observe(context(nil, front: 5), sent: true, selected: nil, pinned: &first)
    try approved.observe(context(8, front: 5), sent: true, selected: nil, pinned: &first)
    XCTAssertThrowsError(try approved.observe(context(nil, front: 5), sent: true, selected: nil, pinned: &first))
    try approved.check(context(8, front: 5), restored: 8)
    XCTAssertThrowsError(try approved.check(context(8), restored: 8))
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
      if attempt.dispatched == true {
        try start.observe(samples.removeFirst(), sent: true, selected: 8, pinned: &pin)
      }
    }, invalidate: {}, send: { sends += 1 }, read: { 8 }, pause: {}))
    XCTAssertEqual(sends, 1)
    XCTAssertEqual(samples.count, 2)
  }

  func testApprovedReopenWaitsForAXWithoutRepeatingDispatch() throws {
    let fence = SessionFence(activity: { 0 })
    try fence.open("app", 1)
    let plan = WindowCommand(lease: "app", operation: "show", action: "show", target: "instance",
      epoch: 1, mechanism: .reopen, deadline: .now + .seconds(2), reopenFocus: true)
    var sends = 0
    var responses: [AXError] = [.cannotComplete, .success, .success, .success, .success]
    let result = try plan.run(access: fence, activity: 0, resolve: { .reopen }) { attempt in
      let receiver = try WindowRecovery.once(attempt: attempt, check: {
        try fence.checkDispatch("app", epoch: 1, action: "show", activity: 0)
        guard attempt.dispatched == true else { return }
        attempt.focusChanged = true
        let _: Int? = try AXUIElement.checkedRead(budget: nil, allowPending: true,
          setTimeout: { _ in .success }, copy: { (responses.removeFirst(), 7) })
      }, invalidate: {}, send: { sends += 1 }, read: { 7 }, pause: {})
      attempt.receiver = receiver == 7
      attempt.onCurrentSpace = true
    }
    XCTAssertEqual(sends, 1)
    XCTAssertTrue(responses.isEmpty)
    XCTAssertEqual(result.focusChanged, true)
    XCTAssertThrowsError(try AXUIElement.checkedRead(budget: nil,
      setTimeout: { _ in .success }, copy: { (.cannotComplete, 7) })) {
      XCTAssertEqual($0 as? Refusal, .unavailable)
    }
    XCTAssertThrowsError(try AXUIElement.checkedRead(budget: nil, allowPending: true,
      setTimeout: { _ in .success }, copy: { (.apiDisabled, 7) })) {
      XCTAssertTrue($0 is AXPermissionDenied)
    }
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
