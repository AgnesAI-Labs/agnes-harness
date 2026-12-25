import Foundation
import XCTest

@testable import CUAFeatures

final class FenceTests: XCTestCase {
  func testWindowActivityIsBoundToTheRecipientAndRequiresFreshReferences() throws {
    let events = WindowActivity()
    let fence = SessionFence(windowActivity: events)
    try fence.open("app", 1)
    events.publish(["one": .init(pid: 17, id: 11), "two": .init(pid: 17, id: 12)])
    try events.select("one")
    let before = fence.activity
    try fence.observeActivity(before)
    XCTAssertFalse(events.record(pid: 18, id: 11))
    XCTAssertFalse(events.record(pid: 17, id: 11, time: 0))
    events.desktopClick()
    XCTAssertEqual(fence.activity, before)
    XCTAssertFalse(events.record(pid: 17, id: 12))
    try fence.checkInput(before)
    XCTAssertThrowsError(try events.select("two"))
    try events.select("one")
    XCTAssertTrue(events.record(pid: 17, id: 11))
    XCTAssertThrowsError(try fence.checkInput(before))
    XCTAssertThrowsError(try events.select("one"))
    events.publish(["fresh": .init(pid: 17, id: 11)])
    try events.select("fresh")
    try fence.checkInput(fence.activity)
    XCTAssertFalse(events.record(pid: 18, id: nil))
    XCTAssertTrue(events.record(pid: 17, id: nil))
  }

  func testStepApprovalDoesNotForgiveTargetInputOrAffectAnotherConnection() throws {
    let events = WindowActivity(), other = WindowActivity()
    let fence = SessionFence(windowActivity: events)
    try fence.open("app", 1)
    for watch in [events, other] {
      watch.publish(["w": .init(pid: 5, id: 34)])
      try watch.select("w")
    }
    let tracker = ActivityTracker()
    let before = ActivityTracker.stamp(fence)
    events.review(true)
    tracker.recordDesktopClick(at: ProcessInfo.processInfo.systemUptime)
    events.desktopClick()
    XCTAssertTrue(tracker.allows(before, current: ActivityTracker.stamp(fence), step: true))
    XCTAssertTrue(events.record(pid: 5, id: 34))
    XCTAssertFalse(tracker.allows(before, current: ActivityTracker.stamp(fence), step: true))
    XCTAssertFalse(other.stale)
    XCTAssertEqual(other.count, 0)
    events.review(false)
    XCTAssertThrowsError(try fence.requireControl())
  }

  func testSpaceChangeRetiresWindowsWithoutDroppingTheApplication() throws {
    let events = WindowActivity()
    let fence = SessionFence(windowActivity: events)
    try fence.open("app", 1)
    fence.spaceChanged()
    try fence.heartbeat()
    try fence.check("app", 1)
    events.publish(["old": .init(pid: 9, id: 7)])
    try events.select("old")
    fence.spaceChanged()
    XCTAssertThrowsError(try events.select("old"))
    try fence.check("app", 1)
    events.publish(["fresh": .init(pid: 9, id: 7)])
    try events.select("fresh")
    try fence.dispatch("app", epoch: 1, action: "input", activity: fence.activity) {
      fence.spaceChanged()
      XCTAssertThrowsError(try fence.checkDispatch("app", epoch: 1, action: "input", activity: 0))
    }
    XCTAssertThrowsError(try fence.heartbeat())
  }

  func testSharedReconnectDistinguishesActivityFromUnconfirmedRelease() throws {
    let marker = Data(repeating: 3, count: 16)
    XCTAssertFalse(try ResumeMarker.sharedResume(marker, controlEpoch: 0))
    XCTAssertTrue(try ResumeMarker.sharedResume(marker, controlEpoch: 1))
    XCTAssertThrowsError(try ResumeMarker.sharedResume(marker + Data([1]), controlEpoch: 0))
    XCTAssertThrowsError(try ResumeMarker.sharedResume(Data([1]), controlEpoch: 0))
  }

  func testReadOnlyCloseEchoesLeaseEpochUnlessInterrupted() throws {
    let fence = SessionFence(activity: { 0 })
    try fence.open("one", 7)
    XCTAssertEqual(try fence.stop("one", epoch: nil)["epoch"] as? Int, 7)
    try fence.open("two", 8)
    _ = try fence.stop("two", epoch: 9)
    XCTAssertEqual(try fence.stop("two", epoch: nil)["epoch"] as? Int, 9)
  }

  func testOnlyOneLeaseUntilCloseAndNoReentryDuringCleanup() throws {
    let f = SessionFence(activity: { 0 })
    try f.open("editor", 0)
    XCTAssertThrowsError(try f.open("reader", 0))
    _ = try f.stop("editor", epoch: 1)
    XCTAssertThrowsError(try f.open("other", 0))
    _ = try f.stop("editor", epoch: nil)
    XCTAssertThrowsError(try f.open("late", 0))
    try f.open("fresh", 1)
    try f.dispatch("fresh", epoch: 1, action: "write", activity: 0) {
      XCTAssertEqual(try f.stop("fresh", epoch: nil)["cleanup"] as? String, "unknown")
      XCTAssertThrowsError(try f.open("racing", 1))
    }
    XCTAssertThrowsError(try f.open("after", 1))
  }

  func testCancelReportsInFlightAndSealsLease() throws {
    var count = 0
    let f = SessionFence(activity: { count })
    try f.open("lease", 0)
    try f.dispatch("lease", epoch: 0, action: "write", activity: f.activity) {
      try f.checkDispatch("lease", epoch: 0, action: "write", activity: 0)
      count += 1
      XCTAssertThrowsError(try f.checkDispatch("lease", epoch: 0, action: "write", activity: 0))
      XCTAssertThrowsError(
        try f.checkDispatch("lease", epoch: 0, action: "write", activity: f.activity))
      let stopped = try f.stop("lease", epoch: 1)
      XCTAssertThrowsError(
        try f.checkDispatch("lease", epoch: 0, action: "write", activity: f.activity))
      XCTAssertEqual(stopped["inFlight"] as? [String], ["write"])
      XCTAssertEqual(stopped["cleanup"] as? String, "unknown")
    }
    XCTAssertThrowsError(
      try f.dispatch("lease", epoch: 1, action: "late", activity: f.activity) { XCTFail() })
    XCTAssertEqual(try f.stop("lease", epoch: nil)["cleanup"] as? String, "clear")
  }
  func testUserActivityInvalidatesPlanAndDuplicateActionIsRejected() throws {
    var count = 0
    let f = SessionFence(activity: { count })
    try f.open("lease", 0)
    let initial = f.activity
    XCTAssertTrue(CreatedEditor.unchanged(initial, current: initial, approvalClick: false))
    XCTAssertFalse(CreatedEditor.unchanged(initial, current: initial + 1, approvalClick: false))
    XCTAssertTrue(CreatedEditor.unchanged(initial, current: initial + 1, approvalClick: true))
    XCTAssertFalse(CreatedEditor.unchanged(initial, current: initial + 2, approvalClick: true))
    XCTAssertFalse(CreatedEditor.unchanged(initial, current: initial, approvalClick: true))
    count += 1
    XCTAssertThrowsError(
      try f.dispatch("lease", epoch: 0, action: "write", activity: initial) { XCTFail() })
    XCTAssertThrowsError(
      try f.dispatch("lease", epoch: 0, action: "write", activity: f.activity) { XCTFail() })
    let fresh = SessionFence(activity: { count })
    try fresh.open("new", 1)
    XCTAssertEqual(try fresh.dispatch("new", epoch: 1, action: "write", activity: count) { 42 }, 42)
    XCTAssertThrowsError(
      try fresh.dispatch("new", epoch: 1, action: "write", activity: count) { XCTFail() })
    f.invalidate()
    XCTAssertThrowsError(try f.check("lease")) {
      XCTAssertEqual(DiagnosticSession.failureCode($0), "CONTROL_LOST")
    }
  }
}

extension FenceTests {
  func testLoginLockAcrossHomesAndProcessExit() throws {
    let path = try LoginLock.loginPath()
    if let expected = ProcessInfo.processInfo.environment["AGH_LOCK_CHILD"] {
      guard path == expected else { _exit(43) }
      // Exit with the descriptor open. The kernel must release it on exit.
      do {
        let lock = try LoginLock(path: ProcessInfo.processInfo.environment["AGH_TEST_LOCK"]!)
        withExtendedLifetime(lock) { _exit(41) }
      } catch { _exit(42) }
    }
    let fixture = path + "." + ref()
    defer { try? FileManager.default.removeItem(atPath: fixture) }
    func contender() throws -> Int32 {
      let child = Process()
      child.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
      child.arguments = [
        "xctest", "-XCTest",
        "DesktopRuntimeTests.FenceTests/testLoginLockAcrossHomesAndProcessExit",
        Bundle(for: FenceTests.self).bundlePath,
      ]
      let home = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
      try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
      defer { try? FileManager.default.removeItem(at: home) }
      child.environment = ["AGH_LOCK_CHILD": path, "AGH_TEST_LOCK": fixture, "AGH_HOME": home.path]
      child.standardOutput = FileHandle.nullDevice
      try child.run()
      child.waitUntilExit()
      return child.terminationStatus
    }
    let f = SessionFence(activity: { 0 })
    do {
      let arbiter = try InputArbiter(f, holding: LoginLock(path: fixture))
      try f.open("review", 0)
      try withExtendedLifetime(arbiter) {
        XCTAssertEqual(try contender(), 42)
        _ = try f.stop("review", epoch: nil)
        XCTAssertEqual(try contender(), 42)
      }
    }
    XCTAssertEqual(try contender(), 41)
    XCTAssertTrue(try LoginLock(path: fixture).current)
  }

  func testReviewedActivityCannotBeRebasedOrResumedAfterStop() throws {
    var ticks = 0
    let f = SessionFence(activity: { ticks })
    try f.open("a", 0)
    var sends = 0
    try f.guarding(activity: 0, {}) {
      ticks += 1
      XCTAssertThrowsError(
        try f.dispatch("a", epoch: 0, action: "old", activity: ticks) { sends += 1 })
    }
    XCTAssertThrowsError(try f.requireControl())
    let f2 = SessionFence(activity: { ticks })
    try f2.open("a", 0)
    try f2.guarding(activity: ticks, {}) {
      try f2.dispatch("a", epoch: 0, action: "current", activity: ticks) {
        for segment in 0...2 {
          if segment == 1 { ticks += 1 }
          if segment == 2 { f2.invalidate() }
          if (try? f2.checkDispatch("a", epoch: 0, action: "current", activity: ticks)) != nil {
            sends += 1
          }
        }
      }
    }
    XCTAssertEqual(sends, 1)
  }

  func testOnlyOneContemporaneousDesktopClickCanExplainReview() {
    let tracker = ActivityTracker()
    let start = ActivityTracker.Stamp(count: 10, left: 4, uptime: 2)
    let click = ActivityTracker.Stamp(count: 11, left: 5, uptime: 3)
    XCTAssertTrue(tracker.allows(start, current: start, step: false))
    XCTAssertFalse(tracker.allows(start, current: click, step: true))
    tracker.recordDesktopClick(at: 1)
    XCTAssertFalse(tracker.allows(start, current: click, step: true))
    tracker.recordDesktopClick(at: 2.5)
    XCTAssertTrue(tracker.allows(start, current: click, step: true))
    XCTAssertTrue(tracker.allowsChord(start, current: start, appMode: true))
    XCTAssertFalse(tracker.allowsChord(start, current: click, appMode: true))
    XCTAssertFalse(tracker.allowsChord(start, current: start, appMode: false))
    XCTAssertTrue(tracker.allowsChord(start, current: click, appMode: false))
    XCTAssertFalse(tracker.allows(start, current: click, step: false))
    for changed in [
      ActivityTracker.Stamp(count: 11, left: 4, uptime: 3),
      ActivityTracker.Stamp(count: 12, left: 5, uptime: 3),
      ActivityTracker.Stamp(count: 12, left: 6, uptime: 3),
    ] {
      XCTAssertFalse(tracker.allows(start, current: changed, step: true))
    }
    // Equality of counters cannot make an invalid time interval trustworthy.
    for time in [1.9, .nan, .infinity] {
      let invalid = ActivityTracker.Stamp(count: 10, left: 4, uptime: time)
      XCTAssertFalse(tracker.allowsChord(start, current: invalid, appMode: true))
    }
    XCTAssertFalse(tracker.allows(start,
      current: .init(count: 11, left: 5, uptime: .infinity), step: true))
    tracker.endReviewMonitoring()
    XCTAssertFalse(tracker.allows(start, current: click, step: true))
  }

  func testWindowAdmissionUsesTheActualReceiverAndInputDomain() {
    for op in [WindowOperation.restore, .restoreSelected, .unhide, .reopen, .raise, .activate] {
      let policy = InputAdmission(op)
      let required = (op == .raise || op == .activate) ? 1.0 : 0.5
      for type in [CGEventType.keyDown, .keyUp, .flagsChanged] {
        XCTAssertFalse(policy.ready(age: { $0 == type ? required - 0.001 : 10 }, held: { false }))
        XCTAssertTrue(policy.ready(age: { $0 == .mouseMoved ? 0 : required }, held: { false }))
      }
      XCTAssertFalse(policy.ready(age: { _ in 10 }, held: { true }))
      XCTAssertFalse(policy.ready(age: { _ in .nan }, held: { false }))
    }
    for policy in [InputAdmission(.move), InputAdmission(.satisfied), .background, .directedKey, .release] {
      XCTAssertTrue(policy.ready(age: { _ in 0 }, held: { true }))
    }
    XCTAssertFalse(InputAdmission.system.ready(age: { $0 == .mouseMoved ? 0.499 : 5 }, held: { false }))
    XCTAssertTrue(InputAdmission.system.ready(age: { _ in 0.5 }, held: { false }))
  }

  func testInputDiagnosticsExcludePrivatePayloadsAndDistinguishDispatch() throws {
    let marker = "synthetic.private.text"
    let trace = InputDiagnostic(try signedCall("getApp", ["selector": marker]))
    trace.stage = .beforeSend
    trace.waited = .milliseconds(15)
    XCTAssertEqual(trace.summary(error: Refusal.unconfirmed),
      "method=getApp policy=background stage=verification input=unknown waitedMs=15 next=verify")
    XCTAssertFalse(trace.summary(error: NSError(domain: marker, code: 0)).contains(marker))
    XCTAssertTrue(trace.summary(error: RequestScheduler.Timeout()).contains("stage=queue"))
    XCTAssertTrue(trace.summary(error: Refusal.cleanupFailed).contains("stage=cleanup"))
    XCTAssertTrue(trace.summary(dispatched: false).contains("dispatched=false"))
    XCTAssertTrue(trace.summary(dispatched: true).contains("dispatched=true"))

    for delivered in [false, true] {
      var activity = 0
      let fence = SessionFence(activity: { activity })
      try fence.open("lease", 1)
      let command = WindowCommand(lease: "lease", operation: "op", action: "closeWindow",
        target: "target", epoch: 1, mechanism: .close, deadline: .now + .seconds(2))
      var sends = 0
      XCTAssertThrowsError(try command.run(access: fence, activity: 0, resolve: { .close }) { attempt in
        if delivered {
          sends += 1
          attempt.dispatched = true
        }
        activity += 1
        try fence.checkDispatch("lease", epoch: 1, action: "op", activity: 0)
        sends += 1
      }) { error in
        XCTAssertEqual(DiagnosticSession.failureCode(error), delivered ? "UNKNOWN_OUTCOME" : "USER_BUSY")
        let line = trace.summary(error: error)
        XCTAssertTrue(line.contains(delivered ? "stage=verification" : "stage=beforeSend"))
        XCTAssertEqual(line.contains("dispatched="), !delivered)
        if !delivered { XCTAssertTrue(line.contains("dispatched=false")) }
      }
      XCTAssertEqual(sends, delivered ? 1 : 0)
    }
  }

  func testLaunchReceiptSurvivesBindingAndDeliveryFailuresOnlyForItsOwnRequest() throws {
    for (name, params) in [("getApp", ["selector": "candidate"]), ("launchApp", ["appHandle": "app"])] {
      let call = try signedCall(name, params)
      let other = try signedCall(name, params, operation: call.operation, lease: "other")
      let reused = LaunchAttempt()
      XCTAssertEqual(try reused.open(call) { _ in 7 }, 7)
      XCTAssertNil(reused.failure(Refusal.stale))

      let lost = LaunchAttempt()
      XCTAssertThrowsError(try lost.open(call) { dispatch in
        dispatch()
        throw InputYield()
      }) { XCTAssertEqual($0 as? Refusal, .unconfirmed) }
      XCTAssertNil(lost.failure(Refusal.stale))

      let opened = LaunchAttempt()
      try opened.open(call) { dispatch in dispatch() }
      XCTAssertNil(opened.failure(Refusal.cleanupFailed))
      let failure = try XCTUnwrap(opened.failure(InputYield()))
      let line = InputDiagnostic(call).summary(error: failure)
      XCTAssertTrue(line.contains("stage=verification"))
      XCTAssertTrue(line.contains("dispatched=true"))
      let fields = DiagnosticSession.failureFields(failure, method: "operate") { call }
      XCTAssertEqual(fields["code"] as? String, "READBACK_FAILED")
      XCTAssertNil(fields["axCode"])
      let stale = DiagnosticSession.failureFields(failure, method: "operate") { other }
      XCTAssertEqual(stale["code"] as? String, "UNKNOWN_OUTCOME")
      let wrongPhase = DiagnosticSession.failureFields(failure, method: "open") { call }
      XCTAssertEqual(wrongPhase["code"] as? String, "UNKNOWN_OUTCOME")
      let invalid = DiagnosticSession.failureFields(failure, method: "operate") { throw Refusal.forbidden }
      XCTAssertEqual(invalid["code"] as? String, "UNKNOWN_OUTCOME")
      XCTAssertThrowsError(try opened.open(call) { _ in XCTFail("repeated launch") })
    }
  }

  func testBeforeDispatchRefusalsPreserveZeroDelivery() throws {
    for (error, code) in [
      (RequestScheduler.Timeout() as Error, "DESKTOP_QUEUE_TIMEOUT"),
      (Refusal.stale, "STALE_TARGET"), (InputYield(), "USER_BUSY"),
      (CancellationError(), "CANCELLED"), (Refusal.cleanupFailed, "CLEANUP_FAILED"),
      (Refusal.unconfirmed, "UNKNOWN_OUTCOME"),
    ] {
      XCTAssertEqual(DiagnosticSession.failureCode(error), code)
    }
  }

  func testInputWaitStopsAtTheOriginalBudgetOrCancellation() throws {
    for (policy, limit) in [(InputAdmission.show, 2000), (.activate, 4000), (.system, 1000)] {
      let start = ContinuousClock.now
      var t = start
      let deadline = start + policy.budget
      XCTAssertThrowsError(try policy.wait(until: deadline, now: { t }, ready: { false },
        check: {}, pause: { t += .milliseconds(25) })) { XCTAssertTrue($0 is InputYield) }
      XCTAssertEqual(t, start + .milliseconds(limit))
      t = start
      XCTAssertThrowsError(try policy.wait(until: deadline, now: { t }, ready: { false },
        check: { if t > start { throw CancellationError() } },
        pause: { t += .milliseconds(25) })) { XCTAssertTrue($0 is CancellationError) }
      XCTAssertEqual(t, start + .milliseconds(25))

      // The last HID sample may finish at the deadline or after a revoke.
      t = start
      let shorter = start + .milliseconds(10)
      try policy.wait(until: shorter, now: { t }, ready: { t > start },
        check: {}, pause: { t = shorter - .milliseconds(1) })
      XCTAssertEqual(t, shorter - .milliseconds(1))
      t = start
      XCTAssertThrowsError(try policy.wait(until: shorter, now: { t }, ready: {
        t = shorter
        return true
      }, check: {}, pause: { XCTFail() })) { XCTAssertTrue($0 is InputYield) }
      t = start
      let fence = SessionFence(activity: { 0 }, now: { t })
      try fence.open("wait", 1)
      XCTAssertThrowsError(try policy.wait(until: deadline, now: { t }, ready: {
        _ = try? fence.stop("wait", epoch: 2)
        return true
      }, check: { try fence.check("wait", 1) }, pause: { XCTFail() })) {
        XCTAssertEqual(DiagnosticSession.failureCode($0), "CONTROL_LOST")
      }
    }
    let instant = ContinuousClock.now
    try InputAdmission.release.wait(until: instant, now: { instant },
      ready: { XCTFail("Release must not sample idle state"); return false },
      check: {}, pause: { XCTFail("Release must not wait") })
    XCTAssertThrowsError(try InputAdmission.release.wait(until: instant, now: { instant },
      ready: { true }, check: { throw Refusal.stale }, pause: { XCTFail() }))
  }

  func testHoverRequiresActualTopWindowAndQuietExit() {
    let tracker = ActivityTracker()
    let rect = CGRect(x: 0, y: 0, width: 30, height: 30)
    let a = WindowLayer(id: 1, pid: 1, bounds: rect, layer: 0, alpha: 1)
    let b = WindowLayer(id: 2, pid: 2, bounds: rect, layer: 0, alpha: 1)
    let now = ContinuousClock.now
    func hit(_ layers: [WindowLayer], _ top: CGWindowID) -> ActivityTracker.Hit {
      ActivityTracker.hit(layers, top: top, pid: 1, rect: rect, window: 1)
    }
    XCTAssertTrue(tracker.quiet(hit([b], 2), now: now))
    XCTAssertTrue(tracker.quiet(hit([b, a], 2), now: now))
    let duplicate = WindowLayer(id: 1, pid: 2, bounds: rect, layer: 0, alpha: 1)
    XCTAssertEqual(hit([duplicate, a], 1), .unknown)
    XCTAssertEqual(hit([duplicate], 1), .unknown)
    let moved = WindowLayer(id: 1, pid: 1, bounds: rect.offsetBy(dx: 1, dy: 0), layer: 0, alpha: 1)
    XCTAssertEqual(hit([moved], 1), .unknown)
    XCTAssertFalse(tracker.quiet(hit([a, b], 1), now: now))
    XCTAssertFalse(tracker.quiet(hit([a], 1), now: now + .seconds(10)))
    XCTAssertFalse(tracker.quiet(.outside, now: now + .milliseconds(10499)))
    XCTAssertTrue(tracker.quiet(.outside, window: 2, now: now + .milliseconds(10500), movementAge: 0.01))
    XCTAssertFalse(tracker.quiet(.outside, now: now + .milliseconds(10500), movementAge: 0.01))
    XCTAssertTrue(tracker.quiet(.outside, now: now + .milliseconds(10999)))
    XCTAssertFalse(tracker.quiet(hit([], 1), now: now + .seconds(11)))
  }
}

extension FenceTests {
  func testStopDuringFinalCheckDoesNotWaitForTheWorkLane() throws {
    let fence = SessionFence(activity: { 0 })
    try fence.open("session", 0)
    let stopped = DispatchSemaphore(value: 0)
    var checks = 0
    try fence.guarding(
      activity: 0,
      {
        checks += 1
        if checks == 2 {
          DispatchQueue.global().async {
            let result = try? fence.stop("session", epoch: 1)
            XCTAssertEqual(result?["inFlight"] as? [String], ["action"])
            stopped.signal()
          }
          XCTAssertEqual(stopped.wait(timeout: .now() + 2), .success)
        }
      }
    ) {
      try fence.dispatch("session", epoch: 0, action: "action", activity: 0) {
        XCTAssertThrowsError(
          try fence.checkDispatch("session", epoch: 0, action: "action", activity: 0))
      }
    }
  }

  func testLocalReviewClickCannotForgiveAdditionalActivity() throws {
    var count = 0
    let fence = SessionFence(activity: { count })
    try fence.open("session", 0)
    try fence.guarding(activity: 0, {}) {
      count = 2
      XCTAssertThrowsError(try fence.confirmLocalClick(before: 0, after: count))
      XCTAssertThrowsError(
        try fence.dispatch("session", epoch: 0, action: "old", activity: count) { XCTFail() })
    }
    XCTAssertThrowsError(try fence.requireControl())
    let next = SessionFence(activity: { count })
    try next.open("session", 0)
    try next.guarding(activity: 2, {}) {
      count = 3
      try next.confirmLocalClick(before: 2, after: count)
      try next.dispatch("session", epoch: 0, action: "new", activity: count) {
        try next.checkDispatch("session", epoch: 0, action: "new", activity: count)
      }
    }
  }
}

extension FenceTests {
  func testRecaptureAndRelistingCannotAdoptRestoredTextOrReviveOldPlans() throws {
    var changes = 9
    let f = SessionFence(activity: { changes })
    try f.open("writer", 0)
    try f.observeActivity(changes)
    changes += 2  // edit, then undo. The visible draft can be identical.
    try f.observeActivity(changes)
    try f.observeActivity(changes)
    XCTAssertThrowsError(try f.requireControl())
    XCTAssertThrowsError(try f.acceptReview(9, current: changes, allowed: false))
    _ = try f.stop("writer", epoch: nil)
    try f.open("reopened", 5)
    try f.observeActivity(changes)
    XCTAssertThrowsError(
      try f.dispatch("reopened", epoch: 5, action: "rebased", activity: changes) { XCTFail() })
  }

  func testResumeMarkerSurvivesReconnectAndRejectsLateDecision() throws {
    if ProcessInfo.processInfo.environment["AGH_TEST_RESUME_MARKER"] == "1" {
      let data = try ResumeMarker(fd: STDIN_FILENO).snapshot()
      _exit(data.count == 16 ? 43 : 44)
    }
    // Never modify the interactive user's login marker.
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    let fd = Darwin.open(url.path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    try demand(fd >= 0)
    defer {
      Darwin.close(fd)
      try? FileManager.default.removeItem(at: url)
    }
    var count = 1
    let marker = ResumeMarker(fd: fd)
    let automatic = try marker.snapshot()
    XCTAssertTrue(automatic.isEmpty)
    let original = SessionFence(activity: { count })
    original.protect(marker)
    try original.open("old", 0)
    try original.observeActivity(count)
    let armed = try marker.snapshot()
    XCTAssertFalse(armed.isEmpty)
    count += 1
    // Even if close precedes the next observation, the edit is retained.
    _ = try original.stop("old", epoch: nil)
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
    child.arguments = [
      "xctest", "-XCTest",
      "DesktopRuntimeTests.FenceTests/testResumeMarkerSurvivesReconnectAndRejectsLateDecision",
      Bundle(for: FenceTests.self).bundlePath,
    ]
    child.environment = ["AGH_TEST_RESUME_MARKER": "1"]
    child.standardInput = try FileHandle(forReadingFrom: url)
    child.standardOutput = FileHandle.nullDevice
    try child.run()
    child.waitUntilExit()
    XCTAssertEqual(child.terminationStatus, 43)
    let reopened = try FileHandle(forUpdating: url)
    defer { try? reopened.close() }
    let next = ResumeMarker(fd: reopened.fileDescriptor)
    XCTAssertThrowsError(try next.validate(automatic))
    try next.validate(armed)
    let fresh = SessionFence(activity: { count })
    fresh.protect(next)
    try fresh.open("new", 1)
    try fresh.observeActivity(count)
    XCTAssertThrowsError(try marker.validate(armed))
    XCTAssertThrowsError(
      try fresh.dispatch("old", epoch: 0, action: "late", activity: count) { XCTFail() })
    try fresh.acceptReview(count, current: count, allowed: true)
    try fresh.dispatch("new", epoch: 1, action: "fresh", activity: count) {
      try fresh.checkDispatch("new", epoch: 1, action: "fresh", activity: count)
    }
    _ = try fresh.stop("new", epoch: nil)
    XCTAssertTrue(try next.snapshot().isEmpty)
  }

  func testReviewGuardStopsRecaptureAfterEditAndAllowsVerifiedApproval() throws {
    let tracker = ActivityTracker()
    let before = ActivityTracker.Stamp(count: 12, left: 4, uptime: 10)
    let after = ActivityTracker.Stamp(count: 13, left: 5, uptime: 11)
    var sent = [String]()
    func attempt(_ fence: SessionFence, original: ActivityTracker.Stamp, name: String) throws {
      try tracker.withReview(fence, original: original, current: after, step: true, check: {}) {
        try fence.dispatch("lease", epoch: 0, action: name, activity: after.count) {
          try fence.checkDispatch("lease", epoch: 0, action: name, activity: after.count)
          sent.append(name)
        }
      }
    }
    let paused = SessionFence(activity: { after.count })
    try paused.open("lease", 0)
    try paused.observeActivity(before.count)
    XCTAssertThrowsError(try attempt(paused, original: before, name: "pending"))
    try paused.observeActivity(after.count)
    XCTAssertThrowsError(try attempt(paused, original: after, name: "recaptured"))
    tracker.recordDesktopClick(at: 10.5)
    XCTAssertThrowsError(try attempt(paused, original: before, name: "late"))
    let fresh = SessionFence(activity: { after.count })
    try fresh.open("lease", 0)
    try fresh.observeActivity(before.count)
    try attempt(fresh, original: before, name: "approved")
    try fresh.observeActivity(after.count)
    try fresh.requireControl()
    XCTAssertEqual(sent, ["approved"])
  }

  func testFinalEditIsStickyButHoverAndVerifiedClickAreNot() throws {
    var count = 10
    let f = SessionFence(activity: { count })
    try f.open("lease", 0)
    try f.observeActivity(count)
    try f.guarding(activity: count, { throw InputYield() }) {
      XCTAssertThrowsError(
        try f.dispatch("lease", epoch: 0, action: "hover", activity: count) { XCTFail() })
    }
    try f.requireControl()
    count += 1
    try f.acceptReview(10, current: count, allowed: true)
    try f.observeActivity(count)
    try f.dispatch("lease", epoch: 0, action: "step", activity: count) {
      count += 1
      XCTAssertThrowsError(try f.checkDispatch("lease", epoch: 0, action: "step", activity: 11))
    }
    try f.observeActivity(count)
    XCTAssertThrowsError(try f.requireControl())
    XCTAssertThrowsError(try f.acceptReview(count, current: count, allowed: true))
  }
}

extension FenceTests {
  func testDisconnectIsLocalAndCannotClearAnotherOwnersMarker() throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    defer { try? FileManager.default.removeItem(at: file) }
    let lock = try LoginLock(path: file.path)
    defer { withExtendedLifetime(lock) {} }
    let a = SessionFence(activity: { 0 })
    let b = SessionFence(activity: { 0 })
    for owner in [a, b] {
      owner.protect(lock.marker)
      try owner.open("lease", 0)
      try owner.observeActivity(0)
    }
    let armed = try lock.marker.snapshot()
    let press = try lock.marker.beginPress()
    _ = try a.stop("lease", epoch: nil)
    a.invalidate()
    try b.heartbeat()
    try b.check("lease")
    XCTAssertThrowsError(try lock.marker.snapshot())
    try lock.marker.endPress(press)
    XCTAssertEqual(try lock.marker.snapshot(), armed)
    _ = try b.stop("lease", epoch: nil)
    XCTAssertTrue(try lock.marker.snapshot().isEmpty)
  }
}

extension FenceTests {
  func testSharedSlotTimeoutCancellationAndUnsafeCleanup() throws {
    let queue = RequestScheduler()
    for n in 0..<8 {
      for _ in 0..<8 { _ = try queue.enqueue("owner-\(n)") }
      XCTAssertThrowsError(try queue.enqueue("owner-\(n)"))
    }
    XCTAssertThrowsError(try queue.enqueue("extra"))
    for n in 0..<8 { queue.cancel("owner-\(n)") }
    XCTAssertEqual(queue.waiting, 0)
    let a = try queue.enter("a", deadline: .now + .seconds(1))
    XCTAssertThrowsError(try queue.enter("b", deadline: .now + .milliseconds(20))) {
      XCTAssertEqual(DiagnosticSession.failureCode($0), "DESKTOP_QUEUE_TIMEOUT")
    }
    let cancelled = expectation(description: "cancel bypassed active writer")
    DispatchQueue.global().async {
      do {
        _ = try queue.enter("b", deadline: .now + .seconds(2))
        XCTFail("cancelled writer entered")
      } catch { XCTAssertTrue(error is CancellationError) }
      cancelled.fulfill()
    }
    let limit = ContinuousClock.now + .seconds(1)
    while queue.waiting == 0 && ContinuousClock.now < limit { usleep(1000) }
    XCTAssertEqual(queue.waiting, 1)
    queue.cancel("b")
    wait(for: [cancelled], timeout: 1)
    queue.leave(a)
    let b = try queue.enter("b", deadline: .now + .seconds(1))
    queue.leave(b, isolated: true)
    XCTAssertThrowsError(try queue.enter("a", deadline: .now + .seconds(1)))
  }
}

extension FenceTests {
  func testSharedSlotSerializesOwnersAndRotatesBeforeReentry() throws {
    let scheduler = RequestScheduler()
    let first = try scheduler.enter("a", deadline: .now + .seconds(1))
    let next = expectation(description: "other owner")
    let last = expectation(description: "returning owner")
    for (index, owner) in ["a", "b"].enumerated() {
      let completion = index == 0 ? last : next
      DispatchQueue.global().async {
        do {
          let ticket = try scheduler.enter(owner, deadline: .now + .seconds(2))
          completion.fulfill()
          scheduler.leave(ticket)
        } catch { XCTFail("unexpected scheduling error: \(error)") }
      }
      let end = ContinuousClock.now + .seconds(1)
      while scheduler.waiting <= index && ContinuousClock.now < end { usleep(1000) }
      XCTAssertEqual(scheduler.waiting, index + 1)
    }
    scheduler.leave(first)
    wait(for: [next, last], timeout: 2, enforceOrder: true)
  }
}

extension FenceTests {
  private final class HeldFixture {
    let scheduler = RequestScheduler()
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    let login: LoginLock
    let connection: ConnectionContext
    let fence: SessionFence
    private let lock = NSLock()
    private var releases = [HeldInputs.Input]()
    private var focused = true
    private final class Clock {
      let lock = NSLock()
      var value = ContinuousClock.now
      func now() -> ContinuousClock.Instant { lock.withLock { value } }
      func advance() { lock.withLock { value += .seconds(5) } }
    }
    private let clock = Clock()
    func expire() { clock.advance() }
    var trace: [HeldInputs.Input] { lock.withLock { releases } }

    init() throws {
      login = try LoginLock(path: file.path)
      connection = ConnectionContext(channels: [:], host: 99, scheduler: scheduler)
      let events = WindowActivity()
      events.publish(["w": .init(pid: 12, id: 4)])
      try events.select("w")
      let clock = self.clock
      fence = ConnectionContext.$current.withValue(connection) {
        SessionFence(windowActivity: events, now: clock.now)
      }
      try connection.protect(fence)
      try fence.protectKeys(login.marker)
      try fence.open("lease", 1)
    }

    deinit {
      connection.cancel()
      try? FileManager.default.removeItem(at: file)
    }

    func loseFocus() { lock.withLock { focused = false } }

    func down(_ input: HeldInputs.Input, target: String = "w", application: Bool = false, confirmed: Bool = true,
      post: @escaping () -> Bool = { true }) throws -> KeyGuardian.Result {
      let ticket = try scheduler.enter(connection.connectionId, deadline: .now + .seconds(1))
      defer { scheduler.leave(ticket) }
      let owner = KeyGuardian.Owner(lease: "lease", action: ref(), epoch: 1)
      return try fence.dispatch("lease", epoch: 1, action: owner.action, activity: 0) {
        fence.hold(owner, activity: 0, target: target, application: application, input: input,
          route: .init(down: post, alive: { [self] in lock.withLock { focused } },
            heartbeat: {}, release: { [self] in
              lock.withLock { releases.append(input) }
              return confirmed
            }))
      }
    }

    func up(_ input: HeldInputs.Input, target: String? = "w") -> KeyGuardian.Result {
      fence.releaseHeld(lease: "lease", epoch: 1, target: target, input: input)
    }
  }

  func testHeldInputCleanupPinsOwnerAndReleasesOnlyOriginalWindow() throws {
    let fixture = try HeldFixture()
    let queue = fixture.scheduler
    let a = fixture.fence
    let b = ConnectionContext(channels: [:], host: 98, scheduler: queue)
    let other = ConnectionContext.$current.withValue(b) { SessionFence(activity: { 0 }) }
    try other.protectKeys(fixture.login.marker)
    try other.open("lease", 1)
    let key = HeldInputs.Input.key("shift")
    XCTAssertEqual(try fixture.down(key), .completed)
    XCTAssertEqual(fixture.up(key, target: nil), .refused)
    XCTAssertThrowsError(try fixture.login.marker.snapshot())
    XCTAssertThrowsError(queue.leave(try queue.enter(b.connectionId, deadline: .now + .milliseconds(20)))) {
      XCTAssertTrue($0 is RequestScheduler.Timeout)
    }
    XCTAssertEqual(other.releaseHeld(lease: "lease", epoch: 1, target: "w", input: key), .refused)
    XCTAssertEqual(a.releaseHeld(lease: "lease", epoch: 2, target: "w", input: key), .refused)
    XCTAssertEqual(try fixture.down(key), .refused)
    XCTAssertEqual(try fixture.down(.button("left"), target: "wrong"), .refused)
    XCTAssertThrowsError(try a.held.inputs(target: "wrong"))
    XCTAssertEqual(fixture.up(key, target: "wrong"), .refused)
    XCTAssertEqual(try fixture.down(.key("left")), .completed)
    XCTAssertEqual(try fixture.down(.key("right")), .refused)
    XCTAssertEqual(try fixture.down(.button("left")), .completed)
    XCTAssertEqual(try fixture.down(.button("right")), .refused)
    XCTAssertEqual(try a.held.inputs(target: "w"), [key, .key("left"), .button("left")])
    XCTAssertTrue(fixture.trace.isEmpty)
    XCTAssertEqual(fixture.up(.button("left")), .completed)
    XCTAssertEqual(fixture.up(.button("left")), .completed)
    XCTAssertThrowsError(try fixture.login.marker.snapshot())
    XCTAssertTrue(a.held.releaseAll())
    XCTAssertEqual(fixture.up(key), .completed)
    XCTAssertEqual(fixture.trace, [.button("left"), .key("left"), key])
    XCTAssertTrue(try fixture.login.marker.snapshot().isEmpty)
    let ticket = try queue.enter(b.connectionId, deadline: .now + .seconds(1))
    queue.leave(ticket)
    _ = try a.stop("lease", epoch: nil)
    try a.open("next", 2)
    XCTAssertEqual(a.releaseHeld(lease: "next", epoch: 2, target: "w", input: key), .refused)
  }

  func testApplicationKeyReleaseUsesOriginalRecipientWithoutRetargetingOrReadingWindows() throws {
    let fixture = try HeldFixture()
    let key = HeldInputs.Input.key("shift")
    XCTAssertEqual(fixture.up(key, target: nil), .refused)
    XCTAssertEqual(try fixture.down(key, application: true), .completed)
    XCTAssertEqual(try fixture.down(.key("left")), .refused)
    XCTAssertEqual(try fixture.down(.key("left"), target: "other", application: true), .refused)
    XCTAssertEqual(fixture.up(key, target: "w"), .refused)
    XCTAssertTrue(fixture.trace.isEmpty)
    XCTAssertEqual(fixture.up(key, target: nil), .completed)
    XCTAssertEqual(fixture.trace, [key])
    XCTAssertEqual(fixture.up(key, target: "w"), .refused)
    XCTAssertEqual(try fixture.down(.button("left"), application: true), .refused)
    XCTAssertTrue(try fixture.login.marker.snapshot().isEmpty)
  }

  func testHeldInputCleanupInterruptsAcrossRequests() throws {
    let interrupts = (0..<50).map { $0.isMultiple(of: 2) ? "disconnect" : "event" }
    for reason in interrupts + ["revoke", "close", "lock", "space", "focus", "timeout"] {
      let fixture = try HeldFixture()
      let fence = fixture.fence
      let key = HeldInputs.Input.key("ctrl")
      XCTAssertEqual(try fixture.down(key), .completed, reason)
      XCTAssertEqual(try fixture.down(.button("left")), .completed, reason)
      switch reason {
      case "disconnect": fixture.connection.cancel()
      case "revoke": XCTAssertEqual(try fence.stop("lease", epoch: 2)["cleanup"] as? String, "clear")
      case "close": XCTAssertEqual(try fence.stop("lease", epoch: nil)["cleanup"] as? String, "clear")
      case "lock": fence.invalidate()
      case "space": fence.spaceChanged()
      case "event": fence.keys.cancel()
      case "focus": fixture.loseFocus()
      case "timeout": fixture.expire()
      default: break
      }
      let ticket = try fixture.scheduler.enter("next", deadline: .now + .seconds(1))
      fixture.scheduler.leave(ticket)
      XCTAssertEqual(fixture.trace, [.button("left"), key], reason)
      XCTAssertTrue(try fixture.login.marker.snapshot().isEmpty, reason)
    }
  }

  func testHeldInputCleanupUnconfirmedReleaseStopsScheduling() throws {
    let fixture = try HeldFixture()
    XCTAssertEqual(try fixture.down(.key("shift")), .completed)
    XCTAssertEqual(try fixture.down(.button("left"), confirmed: false), .completed)
    XCTAssertEqual(try fixture.fence.stop("lease", epoch: 2)["cleanup"] as? String, "unknown")
    XCTAssertEqual(fixture.trace, [.button("left"), .key("shift")])
    XCTAssertTrue(fixture.fence.keys.blocked)
    XCTAssertThrowsError(try fixture.login.marker.snapshot())
    XCTAssertTrue(fixture.scheduler.unsafe)
    XCTAssertThrowsError(try fixture.scheduler.enqueue("other"))
  }
}
