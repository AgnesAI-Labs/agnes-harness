import AppKit
import XCTest

@testable import CUAFeatures

final class PointerTests: XCTestCase {
  let a = CGPoint(x: 10, y: 20)
  let b = CGPoint(x: 34, y: 8)
  let base: Object = ["appHandle": "a", "windowId": "t"]

  func testFolderRequiresDirectLocalDirectoryAndExactSelection() throws {
    let parent = "file:///Lab/"
    let item = try XCTUnwrap(URL(string: "file:///Lab/Item/"))
    XCTAssertTrue(FolderPointer.child(item, of: parent, named: "Item"))
    for raw in ["file:///Lab/Item", "file:///Lab/Other/", "file:///Lab/Item/?x",
      "file:///Lab/Item/#x", "file:///Lab/Sub/Item/", "file://host/Lab/Item/",
      "https://example.invalid/Lab/Item/", "file:///Lab/../Item/"] {
      XCTAssertFalse(FolderPointer.child(try XCTUnwrap(URL(string: raw)), of: parent, named: "Item"))
    }
    for name in ["", ".", "..", "Tool.app", "Secret", "a/b", "%2f", ".hidden"] {
      XCTAssertFalse(FolderPointer.child(item.appendingPathComponent(name, isDirectory: true),
        of: item.absoluteString, named: name))
    }
    func matches(_ after: [Int], _ flags: CGEventFlags, _ before: [Int] = [1]) -> Bool {
      FolderPointer.matches(after, before: before, target: 3, order: [1, 2, 3, 4], flags: flags)
    }
    XCTAssertTrue(matches([3], []))
    XCTAssertTrue(matches([1, 3], .maskCommand))
    XCTAssertTrue(matches([], .maskCommand, [3]))
    XCTAssertTrue(matches([3, 2, 1], .maskShift))
    XCTAssertFalse(matches([1, 2, 3], .maskCommand))
    XCTAssertFalse(matches([1, 3], .maskShift))
    XCTAssertFalse(matches([3], .maskShift, []))
    XCTAssertFalse(matches([3], [], [1, 2]))
    XCTAssertFalse(matches([3, 3], []))
    XCTAssertFalse(matches([1, 4], .maskCommand))
    var r = base.merging(["elementId": "e", "snapshotId": "o"]) { $1 }
    func allowed() throws -> Bool { try FolderPointer.permits(PointerRequest(method: "click", params: r)) }
    for mods in [[], ["shift"], ["command"], ["ctrl"], ["alt"], ["shift", "command"]] {
      r["modifiers"] = mods
      XCTAssertEqual(try allowed(), mods.isEmpty || mods == ["shift"] || mods == ["command"])
    }
    r["modifiers"] = ["command"]
    r["clickCount"] = 2
    XCTAssertFalse(try allowed())
    r["modifiers"] = [String]()
    XCTAssertTrue(try allowed())
    r["clickCount"] = 1
    r["holdMs"] = 5
    XCTAssertFalse(try allowed())
    r["holdMs"] = nil
    r["mouseButton"] = "right"
    XCTAssertTrue(try allowed())
    r["mouseButton"] = "middle"
    XCTAssertFalse(try allowed())
  }

  func testPointerBindingCannotAlsoArmPaste() {
    let pair = PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b,
      drag: .init(duration: 2000, steps: 32))
    let click = PointerPair(button: .right, flags: 0, clicks: 1, start: a, end: nil)
    XCTAssertTrue(click.acceptsAtomicHold(5000))
    XCTAssertFalse(click.acceptsAtomicHold(5001))
    XCTAssertTrue(pair.acceptsAtomicHold(2000))
    XCTAssertFalse(pair.acceptsAtomicHold(2001))
    XCTAssertFalse(PointerPair(button: .left, flags: CGEventFlags.maskSecondaryFn.rawValue,
      clicks: 1, start: a, end: b, drag: .standard).valid)
    var binding = KeyWatch.Binding(
      parent: 10, target: 11, launched: 1, tag: 1, code: 0, hold: 2000,
      pointer: pair)
    XCTAssertTrue(binding.valid)
    binding.key = "ArrowLeft"
    XCTAssertFalse(binding.valid)
  }

  func testDesktopStopBeforeNextDragSegmentReleasesExactlyOnce() throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    let lock = try LoginLock(path: file.path)
    defer {
      withExtendedLifetime(lock) {}
      try? FileManager.default.removeItem(at: file)
      try? FileManager.default.removeItem(atPath: file.path + ".control")
    }
    let control = try DesktopControl(loginPath: file.path)
    let fence = SessionFence(desktopControl: control, activity: { 0 })
    try fence.protectKeys(lock.marker)
    try fence.open("l", 0)
    let click = KeyGuardian.Owner(lease: "l", action: "click", epoch: 0)
    var clicks = [String]()
    let tapped = try fence.dispatch("l", epoch: 0, action: "click", activity: 0) {
      fence.keys.gesture(
        click, hold: 0, marker: lock.marker, alive: { fence.holding(click, activity: 0) },
        down: { clicks.append("down") }, heartbeat: { XCTFail("Zero must not add a hold") },
        release: { clicks.append("up"); return true })
    }
    XCTAssertEqual(tapped, .completed)
    XCTAssertEqual(clicks, ["down", "up"])
    XCTAssertEqual(try lock.marker.snapshot().count, 0)
    let owner = KeyGuardian.Owner(lease: "l", action: "drag", epoch: 0)
    var trace = [String]()
    let stopped = expectation(description: "desktop stop confirmed")
    let result = try fence.dispatch("l", epoch: 0, action: "drag", activity: 0) {
      fence.keys.gesture(
        owner, hold: 1000, marker: lock.marker, dragging: true,
        alive: { fence.holding(owner, activity: 0) },
        down: { trace.append("down") },
        heartbeat: {
          trace.append("segment")
          DispatchQueue.global().async {
            XCTAssertEqual(try? control.stopAll().controlEpoch, 1)
            stopped.fulfill()
          }
          let limit = ContinuousClock.now + .milliseconds(80)
          while control.current && ContinuousClock.now < limit { usleep(500) }
        },
        release: { trace.append("up"); return true })
    }
    XCTAssertEqual(result, .interrupted)
    XCTAssertEqual(trace, ["down", "segment", "up"])
    XCTAssertThrowsError(try fence.check("l"))
    XCTAssertEqual(try lock.marker.snapshot().count, 0)
    wait(for: [stopped], timeout: 2)
  }

  func testDragEndpointsRequireOnePlaneAndDistinctPoints() throws {
    let params = base.merging(["fromX": 0, "fromY": 4, "toX": 40, "toY": 4, "relative": true]) { $1 }
    let press = try XCTUnwrap(PointerRequest(method: "drag", params: params).press)
    let geometry = FrameGeometry(bounds: CGRect(x: -900, y: 80, width: 500, height: 500),
      width: 1000, height: 1000)
    let cue = try PointerRequest(method: "drag", params: params).windowFeedback(in: geometry, revealed: [])
    XCTAssertEqual(cue.point, CGPoint(x: 0, y: 2))
    XCTAssertEqual(cue.gesture, .drag(to: CGPoint(x: 20, y: 2), milliseconds: 400))
    XCTAssertEqual(press.duration, 400)
    XCTAssertEqual(press.drag?.steps, 20)
    for (duration, steps) in [(1, 1), (400, 3), (400, 20), (100, 4), (5000, 240)] {
      let timing = PointerRequest.DragTiming(duration: duration, steps: steps)
      let input = try PointerRequest(method: "drag", params: params, drag: timing)
      let plan = try XCTUnwrap(input.press)
      XCTAssertEqual(plan.duration, duration)
      XCTAssertEqual(plan.drag?.steps, steps)
      let pair = PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b, drag: plan.drag)
      let config = KeyWatch.Binding(parent: 10, target: 11, launched: 1, tag: 1, code: 0,
        hold: duration, pointer: pair)
      let decoded = try JSONDecoder().decode(KeyWatch.Binding.self, from: JSONEncoder().encode(config))
      XCTAssertTrue(decoded.valid)
      XCTAssertEqual(decoded.pointer?.drag, timing)
      XCTAssertFalse(pair.acceptsAtomicHold(duration - 1))
      let motion = PointerMotion(from: a, to: b, drag: plan.drag)
      let receipt = PointerReceipt(try XCTUnwrap(decoded.pointer), sender: 77, tag: 12)
      receipt.observeTagged(.leftMouseDown, pid: 77, point: a)
      for step in 0..<steps {
        let elapsed = (step * duration * 1_000_000 + steps - 1) / steps
        let point = try XCTUnwrap(motion.next(now: motion.began + .nanoseconds(elapsed)))
        receipt.observeTagged(.leftMouseDragged, pid: 77, point: point)
      }
      XCTAssertTrue(motion.complete)
      receipt.observeTagged(.leftMouseUp, pid: getpid(), point: b)
      XCTAssertTrue(receipt.complete(hold: duration))
      XCTAssertFalse(receipt.complete(hold: duration - 1))
    }
    for (duration, steps) in [(0, 20), (5001, 20), (400, 0), (400, 241), (Int.max, Int.max)] {
      let invalid = PointerRequest.DragTiming(duration: duration, steps: steps)
      XCTAssertThrowsError(try PointerRequest(method: "drag", params: params, drag: invalid))
      XCTAssertFalse(PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b, drag: invalid).valid)
    }
    XCTAssertFalse(PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b).valid)
    XCTAssertFalse(PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: nil, drag: .standard).valid)
    for patch: Object in [["toX": 0], ["fromX": 1000], ["toY": -1], ["toX": true],
      ["toY": 3.1], ["from": ["element": "x"]], ["durationMs": 70], ["steps": 7], ["windowId": ""]] {
      XCTAssertThrowsError(try PointerRequest(method: "drag", params: params.merging(patch) { $1 }))
    }
  }

  func testButtonsModifiersAndIPCRejectPartialGestures() throws {
    let p = base.merging(["x": 8, "y": 9]) { $1 }
    for (button, duration) in [("left", 1), ("right", 28), ("middle", 28)] {
      let request = try PointerRequest(method: "click", params: p.merging(["mouseButton": button]) { $1 })
      XCTAssertEqual(request.press?.duration, duration)
      XCTAssertEqual(request.press?.extended, false)
      let zero = try PointerRequest(method: "click",
        params: p.merging(["mouseButton": button, "holdMs": 0]) { $1 })
      XCTAssertEqual(zero.press?.duration, 0)
      XCTAssertFalse(PointerPlan.plainClick(zero))
    }
    for hold in [0, 1, 35, 1000, 5000] {
      let request = try PointerRequest(method: "click", params: p.merging(["holdMs": hold]) { $1 })
      XCTAssertEqual(request.press?.duration, hold)
      XCTAssertEqual(request.press?.extended, true)
      let pair = PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: nil)
      XCTAssertTrue(pair.acceptsAtomicHold(hold))
    }
    XCTAssertFalse(PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b,
      drag: .standard).acceptsAtomicHold(0))
    let double = try XCTUnwrap(PointerRequest(
      method: "click", params: p.merging(["clickCount": 2, "holdMs": 120]) { $1 }).press)
    XCTAssertEqual(double.minimumTime, 320)
    XCTAssertFalse(double.permitsTiming(interval: .nan))
    XCTAssertFalse(double.permitsTiming(interval: 0.200))
    XCTAssertTrue(double.permitsTiming(interval: 0.300))
    let first = DispatchTime.now()
    for elapsed in [0, 199, 200, 299, 300, 301] {
      XCTAssertEqual(
        double.permitsTiming(interval: 0.3, first: first, now: first + .milliseconds(elapsed)),
        (200..<300).contains(elapsed))
    }
    for patch: Object in [["clickCount": 3], ["mouseButton": "wrong"], ["modifiers": ["meta"]],
      ["modifiers": ["shift", "shift"]], ["x": -1], ["holdMs": 5001],
      ["mouseButton": "right", "clickCount": 2], ["elementId": "e"], ["space": "window"]] {
      XCTAssertThrowsError(try PointerRequest(method: "click", params: p.merging(patch) { $1 }))
    }
    XCTAssertThrowsError(try PointerRequest(method: "click", params: base.merging(["elementId": "e"]) { $1 }))
  }

  func testClickNeedsAnAvailableEffectCheckBeforeTheFirstDown() throws {
    let p = base.merging(["x": 8, "y": 9]) { $1 }
    for button in ["left", "right", "middle"] {
      let request = try PointerRequest(method: "click", params: p.merging(["mouseButton": button]) { $1 })
      let press = try XCTUnwrap(request.press)
      for role in [kAXTextAreaRole, kAXSliderRole, kAXCheckBoxRole, kAXRowRole] {
        XCTAssertEqual(PointerPlan.canVerifyClick(press, role: role), button == "left")
        XCTAssertEqual(PointerPlan.canVerifyClick(press, role: role, directed: true),
          button == "left" || role == kAXSliderRole)
      }
    }
    let double = try XCTUnwrap(PointerRequest(
      method: "click", params: p.merging(["clickCount": 2]) { $1 }).press)
    for role in [kAXCheckBoxRole, kAXRadioButtonRole] {
      XCTAssertFalse(PointerPlan.canVerifyClick(double, role: role))
    }
    XCTAssertTrue(PointerPlan.canVerifyClick(double, role: kAXTextFieldRole))
    XCTAssertTrue(PointerPlan.canVerifyClick(double, role: kAXRowRole))
  }

  func testClickIntervalCannotBeExtendedOrBecomeUnknownAfterArming() throws {
    let p = base.merging(["x": 8, "y": 9, "clickCount": 2, "holdMs": 120]) { $1 }
    let press = try XCTUnwrap(PointerRequest(method: "click", params: p).press)
    let first = DispatchTime(uptimeNanoseconds: 1_000_000_000)
    let clicks = PointerPressSequence(press: press, interval: 0.3)
    for invalid in [TimeInterval.nan, .infinity, 0, -1, 0.2] {
      XCTAssertFalse(clicks.permitsDown(first: nil, now: first, current: invalid))
      XCTAssertFalse(clicks.permitsDown(first: first, now: first + .milliseconds(210), current: invalid))
    }
    for elapsed in [199, 200, 219, 220, 299, 300] {
      let now = first + .milliseconds(elapsed)
      XCTAssertEqual(clicks.permitsDown(first: first, now: now, current: 0.22), (200..<220).contains(elapsed))
      XCTAssertEqual(clicks.permitsDown(first: first, now: now, current: 0.5), (200..<300).contains(elapsed))
    }
  }

  func testClickSingleDoesNotWaitOrReportSuccessAfterCancellation() throws {
    let p = base.merging(["x": 8, "y": 9, "holdMs": 0]) { $1 }
    let press = try XCTUnwrap(PointerRequest(method: "click", params: p).press)
    let click = PointerPressSequence(press: press, interval: 0)
    let time = DispatchTime(uptimeNanoseconds: 1_000_000_000)
    for cancel in [false, true] {
      var active = true
      let result = click.run([1], now: { time }, pause: { XCTFail("single click waited") },
        active: { active }, ready: { _ in true }, beforeSend: { XCTAssertTrue($0) },
        perform: { _, prior in
          XCTAssertNil(prior)
          active = !cancel
          return (.completed, time)
        })
      if cancel {
        XCTAssertThrowsError(try requireDelivery(result)) { XCTAssertEqual($0 as? Refusal, .unconfirmed) }
      } else {
        XCTAssertTrue(try requireDelivery(result))
      }
    }
  }

  func testClickSequenceStopsOnUnreadyPeerChangedTargetOrIncompleteReceipt() throws {
    let p = base.merging(["x": 8, "y": 9, "clickCount": 2, "holdMs": 0]) { $1 }
    let press = try XCTUnwrap(PointerRequest(method: "click", params: p).press)
    let clicks = PointerPressSequence(press: press, interval: 0.3)
    for (fault, expected, attempted) in [
      ("missing", KeyGuardian.Result.refused, 0), ("secondNotReady", .refused, 0),
      ("authority", .refused, 0), ("popup", .interrupted, 1), ("stop", .interrupted, 1),
      ("late", .interrupted, 1), ("firstUnknown", .interrupted, 1), ("lostRelease", .isolated, 1),
      ("missingTimestamp", .interrupted, 1), ("lateAck", .interrupted, 1),
      ("lostPeer", .interrupted, 1), ("secondRefused", .interrupted, 2),
      ("secondIsolated", .isolated, 2), ("ok", .completed, 2),
    ] {
      let origin = DispatchTime(uptimeNanoseconds: 1_000_000_000)
      var now = origin
      var attempts = [Int]()
      var checks = [Bool]()
      let result = clicks.run(fault == "missing" ? [1] : [1, 2],
        now: { now }, pause: { now = now + .milliseconds(4) },
        active: { fault != "stop" || now < origin + .milliseconds(50) },
        ready: { $0 != 2 || (fault != "secondNotReady" && (fault != "lostPeer" || now == origin)) },
        beforeSend: { first in
          checks.append(first)
          if fault == "authority" || (!first && fault == "popup") { throw Refusal.stale }
          if !first && fault == "late" { now = origin + .milliseconds(300) }
        }, perform: { index, prior in
          attempts.append(index)
          let down = now
          if index == 1 {
            XCTAssertNil(prior)
            now = now + .milliseconds(24)  // release acknowledgement latency
            if fault == "firstUnknown" { return (.interrupted, down) }
            if fault == "lostRelease" { return (.isolated, down) }
            if fault == "missingTimestamp" { return (.completed, nil) }
            if fault == "lateAck" { now = origin + .milliseconds(220) }
          } else {
            XCTAssertEqual(prior, origin)
            XCTAssertEqual(now, origin + .milliseconds(104))
            if fault == "secondRefused" { return (.refused, down) }
            if fault == "secondIsolated" { return (.isolated, down) }
          }
          return (.completed, down)
        })
      XCTAssertEqual(result, expected, fault)
      XCTAssertEqual(attempts, Array([1, 2].prefix(attempted)), fault)
      if expected == .isolated {
        XCTAssertThrowsError(try requireDelivery(result)) { XCTAssertEqual($0 as? Refusal, .cleanupFailed) }
      }
      if attempted == 2 || fault == "popup" { XCTAssertEqual(checks, [true, false]) }
    }
  }

  func testScrollRequiresBoundedNonzeroAxesAndNeverPresses() throws {
    let roles = [kAXTextAreaRole, kAXScrollAreaRole, kAXGroupRole, kAXScrollAreaRole]
    XCTAssertEqual(try PointerPlan.scrollReceiver(path: Array(roles.indices)) { roles[$0] }, 1)
    XCTAssertThrowsError(try PointerPlan.scrollReceiver(path: Array(roles.indices)) {
      $0 == 1 ? nil : roles[$0]
    })
    let p = base.merging(["x": 5, "y": 3, "deltaLinesX": -10, "deltaLinesY": 10]) { $1 }
    XCTAssertNil(try PointerRequest(method: "scroll", params: p).press)
    for patch: Object in [["deltaLinesX": -11], ["deltaLinesY": 11], ["deltaLinesX": 0, "deltaLinesY": 0],
      ["deltaLinesY": 0.5], ["deltaLinesX": true], ["modifiers": ["ctrl"]]] {
      XCTAssertThrowsError(try PointerRequest(method: "scroll", params: p.merging(patch) { $1 }))
    }
  }

  func testMaskedPixelsAndRelativeThousandthsUseActualOutputDimensions() throws {
    let rect = CGRect(x: -1300, y: 47, width: 1201, height: 713)
    let g = FrameGeometry(bounds: rect, width: 601, height: 357)
    let frame = CGRect(x: -1250, y: 100, width: 121, height: 45)
    let center = CGPoint(x: -1189.5, y: 122.5)
    XCTAssertEqual(try PointerPlan.center(frame, in: rect), center)
    let interior = try g.pixels(frame, inset: 2)
    XCTAssertEqual(try PointerPlan.center(frame, in: rect, mask: (g, interior)), center)
    let small = CGRect(x: frame.minX, y: frame.minY, width: 16, height: 16)
    XCTAssertThrowsError(try PointerPlan.center(frame, in: rect, mask: (g, g.pixels(small))))
    XCTAssertThrowsError(try PointerPlan.center(frame.offsetBy(dx: -51, dy: 0), in: rect))
    XCTAssertThrowsError(try PointerPlan.center(frame, in: rect, clips: [frame.insetBy(dx: 1, dy: 1)]))
    XCTAssertThrowsError(try PointerPlan.center(frame, in: rect, clips: [nil]))
    XCTAssertThrowsError(try PointerPlan.center(.null, in: rect))
    let box = try g.pixels(CGRect(x: -1250, y: 100, width: 120, height: 44), inset: 2)
    let p = try g.pointer(Int(box.midX), Int(box.midY), pixel: true, revealed: [box])
    XCTAssertTrue(CGRect(x: -1250, y: 100, width: 120, height: 44).contains(p))
    XCTAssertEqual(try g.pointer(999, 999, pixel: false, revealed: []), CGPoint(x: -101, y: 759))
    for pt in [(0, 0), (601, 0), (0, 357), (-1, 1)] {
      XCTAssertThrowsError(try g.pointer(pt.0, pt.1, pixel: true, revealed: [box]))
    }
    XCTAssertThrowsError(
      try g.pointer(Int(box.midX), Int(box.midY), pixel: true, revealed: [box, box]))
  }

  func testDragBoundedAndNoLateMotion() {
    let motion = PointerMotion(from: a, to: b, drag: .init(duration: 2000, steps: 32))
    let points = (0...2100).compactMap { motion.next(now: motion.began + .milliseconds($0)) }
    XCTAssertEqual(points.count, 32)
    XCTAssertEqual(points.last, b)
    XCTAssertNil(motion.next(now: motion.began + .milliseconds(2001)))

    // The interval is 62.5 ms. Truncating elapsed time to milliseconds
    // drifts at every odd boundary.
    let exact = PointerMotion(from: a, to: b, drag: .init(duration: 2000, steps: 32))
    for index in 0..<32 {
      let due = exact.began + .microseconds(index * 62_500)
      XCTAssertNil(exact.next(now: due - .microseconds(1)))
      let t = CGFloat(index + 1) / 32
      XCTAssertEqual(exact.next(now: due), CGPoint(x: 10 + 24 * t, y: 20 - 12 * t))
      XCTAssertNil(exact.next(now: due))
    }
    XCTAssertNil(exact.next(now: exact.began + .milliseconds(2000)))
  }

  func testDragMissedStepCannotJumpOrResumeAtDestination() {
    for completed in [0, 1, 8] {
      let motion = PointerMotion(from: a, to: b, drag: .init(duration: 160, steps: 10))
      for i in 0..<completed {
        XCTAssertNotNil(motion.next(now: motion.began + .milliseconds(16 * i)))
      }
      let missed = motion.began + .milliseconds(16 * (completed + 1))
      XCTAssertNil(motion.next(now: missed))
      XCTAssertNil(motion.next(now: motion.began + .milliseconds(159)))
    }
  }

  func testDragRechecksSlotAfterValidationAndNeverRetriesAnInterruptedStep() throws {
    let params = base.merging(["fromX": 190, "fromY": 5, "toX": 10, "toY": 95,
      "relative": true, "modifiers": ["shift"]]) { $1 }
    let press = try XCTUnwrap(PointerRequest(method: "drag", params: params,
      drag: .init(duration: 300, steps: 18)).press)
    let start = CGPoint(x: 190, y: 5), end = CGPoint(x: 10, y: 95)
    let pair = PointerPair(button: press.button, flags: press.flags.rawValue, clicks: press.count,
      start: start, end: end, drag: press.drag)
    // This 300 ms plan has 18 slots. One failed check is terminal
    // even when every subsequent check would pass.
    for (fault, expected) in [("late", 1), ("lostTarget", 9), ("cancel", 17), ("ok", 18)] {
      let motion = PointerMotion(from: start, to: end, drag: press.drag)
      let receipt = PointerReceipt(pair, sender: 77, tag: 123)
      receipt.observeTagged(press.button.down, pid: 77, point: start)
      var now = motion.began
      var posted = [CGPoint]()
      func pulse(_ tick: Int) -> PointerMotion.Pulse {
        motion.advance(now: { now }) { point, current in
          if tick == expected {
            if fault == "late" { now = motion.began + .milliseconds(34) }
            else { return false }
          }
          guard current() else { return false }
          posted.append(point)
          receipt.observeTagged(press.button.drag, pid: 77, point: point)
          return true
        }
      }
      for i in 0..<18 {
        now = motion.began + .milliseconds(17 * i)
        let result = pulse(i)
        if i < expected {
          guard case .moved(let point) = result else { return XCTFail(fault) }
          XCTAssertEqual(point.x, CGFloat(190 - 10 * (i + 1)), accuracy: 1e-9)
          XCTAssertEqual(point.y, CGFloat(5 + 5 * (i + 1)), accuracy: 1e-9)
        } else { XCTAssertEqual(result, .interrupted, fault) }
        if i == 0 { XCTAssertEqual(pulse(i), .waiting) }
      }
      XCTAssertEqual(posted.count, expected, fault)
      XCTAssertEqual(receipt.position, posted.last)
      receipt.observeTagged(press.button.up, pid: getpid(), point: receipt.position)
      XCTAssertTrue(receipt.received())
      XCTAssertEqual(receipt.complete(hold: press.duration), fault == "ok")
      XCTAssertEqual(motion.complete, fault == "ok")
    }
  }

  func testDragReceiptRequiresAllStepsAndReleasesOnlyAtLastObservedPoint() {
    let pair = PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b,
      drag: .init(duration: 64, steps: 4))
    let points = [CGPoint(x: 16, y: 17), CGPoint(x: 22, y: 14), CGPoint(x: 28, y: 11), b,
      CGPoint(x: 12, y: 19)]
    for indices in [[], [0], [0, 1], [0, 1, 2], [0, 1, 2, 3], [0, 2, 3], [3],
      [4, 1, 2, 3], [4, 0, 1, 2, 3]] {
      let receipt = PointerReceipt(pair, sender: 77, tag: 123)
      receipt.observeTagged(.leftMouseDown, pid: 77, point: a)
      for index in indices {
        receipt.observeTagged(.leftMouseDragged, pid: 77, point: points[index])
      }
      let last = indices.last.map { points[$0] } ?? a
      XCTAssertEqual(receipt.position, last)
      XCTAssertFalse(receipt.complete(hold: 64))
      receipt.observeTagged(.leftMouseUp, pid: getpid(), point: last)
      XCTAssertTrue(receipt.received())
      XCTAssertEqual(receipt.complete(hold: 64), indices == [0, 1, 2, 3], "\(indices)")
      receipt.observeTagged(.leftMouseUp, pid: getpid(), point: last)
      XCTAssertFalse(receipt.received())
    }
  }

  func testReleaseRequiresExactTaggedOwnerFlagsPositionAndOrder() throws {
    for button in [PointerRequest.Button.left, .middle, .right] {
      let pair = PointerPair(
        button: button, flags: CGEventFlags.maskShift.rawValue, clicks: 1, start: a, end: b, drag: .standard)
      for fault in [
        "none", "tag", "button", "remap", "flags", "order", "duplicate", "wrongPosition", "timeout",
      ] {
        let receipt = PointerReceipt(pair, sender: getpid(), tag: 133)
        let down = try pair.event(button.down, at: a, tag: 133)
        let move = try pair.event(button.drag, at: b, tag: 133)
        let up = try pair.event(
          button.up, at: fault == "wrongPosition" ? a : b, tag: fault == "tag" ? 111 : 133)
        if fault == "flags" { up.flags = [] }
        if fault == "button" { up.setIntegerValueField(.mouseEventButtonNumber, value: 5) }
        if fault == "remap" { down.setIntegerValueField(.eventSourceUnixProcessID, value: 1) }
        if fault == "order" { receipt.observe(button.up, up) }
        receipt.observe(button.down, down)
        receipt.observe(button.drag, move)
        if fault == "timeout" { receipt.observe(.tapDisabledByTimeout, move) }
        receipt.observe(button.up, up)
        if fault == "duplicate" { receipt.observe(button.up, up) }
        XCTAssertEqual(receipt.received(), fault == "none", fault)
      }
    }
  }

  func testWatcherEOFReleasesOnlyAtLastOwnedDragPoint() throws {
    for (held, duration) in [(false, 2000), (true, 2000), (true, 5000)] {
      let pair = PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b,
        drag: .init(duration: duration, steps: 32))
      let receipt = PointerReceipt(pair, sender: getpid(), tag: 77)
      var sockets: [Int32] = [-1, -1]
      try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
      let link = try WatchLink(sockets[0])
      let remote = try WatchLink(sockets[1])
      let mid = CGPoint(x: 20, y: 15)
      if held {
        receipt.observeTagged(.leftMouseDown, pid: getpid(), point: a)
        receipt.observeTagged(.leftMouseDragged, pid: getpid(), point: mid)
      }
      try demand(remote.send(Data([1])))
      remote.end()
      var releases = [CGPoint]()
      let ok = KeyWatch.monitor(link, hold: duration, receipt: receipt, dragging: true, canRelease: { true }) {
        releases.append(receipt.position)
        receipt.observeTagged(.leftMouseUp, pid: getpid(), point: mid)
      }
      XCTAssertEqual(releases, held ? [mid] : [])
      XCTAssertEqual(remote.read(0, limit: 3), held ? Data([4]) : nil)
      XCTAssertEqual(ok, held)
    }
  }

  func testStopRevokeTakeoverAndDisconnectAllowOnlyCleanup() throws {
    for reason in ["stop", "revoke", "takeover", "disconnect", "wrongUp"] {
      let file = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
      let fd = open(file.path, O_RDWR | O_EXCL | O_CREAT, 0o600)
      try demand(fd >= 0)
      defer {
        close(fd)
        try? FileManager.default.removeItem(at: file)
      }
      let marker = ResumeMarker(fd: fd)
      let fence = SessionFence(activity: { 0 })
      try fence.protectKeys(marker)
      try fence.open("l", 1)
      let owner = KeyGuardian.Owner(lease: "l", action: "drag", epoch: 1)
      var trace = [String]()
      let result = try fence.dispatch("l", epoch: 1, action: "drag", activity: 0) {
        fence.keys.gesture(
          owner, hold: 2000, marker: marker, dragging: true,
          alive: { fence.holding(owner, activity: 0) },
          down: {
            trace.append("down")
            switch reason {
            case "stop": _ = try? fence.stop("l", epoch: nil)
            case "revoke": _ = try? fence.stop("l", epoch: 2)
            case "disconnect": fence.invalidate()
            default: fence.takeover()
            }
          }, heartbeat: { trace.append("drag") },
          release: {
            trace.append("up")
            return reason != "wrongUp"
          })
      }
      XCTAssertEqual(trace, ["down", "up"])
      XCTAssertFalse(fence.holding(owner, activity: 0))
      if reason == "wrongUp" {
        XCTAssertEqual(result, .isolated)
        XCTAssertThrowsError(try SessionFence().protectKeys(marker))
      } else {
        XCTAssertEqual(result, .interrupted)
        try SessionFence().protectKeys(marker)
      }
    }
  }
}

// No activation or event injection. Exercise actual AppKit responder
// dispatch on a private, non-activating window in the test process.
private final class PointerSurface: NSView {
  var events = [NSEvent]()
  let hint = NSTextField(labelWithString: "Option info")
  override func mouseMoved(with event: NSEvent) {
    if bounds.contains(convert(event.locationInWindow, from: nil)) {
      hint.isHidden = false
    }
  }
  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with event: NSEvent) { events.append(event) }
  override func mouseUp(with event: NSEvent) { events.append(event) }
  override func mouseDragged(with event: NSEvent) { events.append(event) }
  override func rightMouseDown(with event: NSEvent) { events.append(event) }
  override func rightMouseUp(with event: NSEvent) { events.append(event) }
  override func otherMouseDown(with event: NSEvent) { events.append(event) }
  override func otherMouseUp(with event: NSEvent) { events.append(event) }
}

// close() can return before WindowServer publishes the first orderBack,
// leaving a fading layer in the next test. Observe both lifecycle edges.
@MainActor
enum PointerLab {
  nonisolated static func bounds(_ frame: CGRect) -> CGRect {
    var rect = frame
    rect.origin.y = CGDisplayBounds(CGMainDisplayID()).maxY - rect.maxY
    return rect
  }

  private static func waitForLayers(_ ready: ([WindowLayer]) -> Bool) throws {
    let deadline = ContinuousClock.now + .seconds(2)
    while !ready(try WindowLayer.current().filter { $0.pid == getpid() }) {
      guard ContinuousClock.now < deadline else { throw Refusal.unavailable }
      _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
    }
  }

  static func checkPlacement(_ window: NSWindow) throws {
    let id = CGWindowID(window.windowNumber)
    let frame = bounds(window.frame)
    try waitForLayers { layers in
      layers.contains { $0.id == id && $0.bounds == frame && $0.alpha == 1 }
    }
  }

  static func close(_ windows: NSWindow...) {
    let ids = windows.map { CGWindowID($0.windowNumber) }
    for window in windows {
      window.orderOut(nil)
      window.close()
    }
    XCTAssertNoThrow(try waitForLayers { layers in
      !layers.contains { ids.contains($0.id) }
    }, "Closed fixture layers still present: \(ids)")
  }
}

extension PointerTests {
  func testControlledAppKitReceiverAndFocus() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_POINTER_LAB"] == "1")
    try MainActor.assumeIsolated {
      _ = NSApplication.shared
      let window = NSWindow(
        contentRect: CGRect(x: 0, y: 0, width: 200, height: 100), styleMask: .titled,
        backing: .buffered, defer: false)
      window.isReleasedWhenClosed = false
      window.animationBehavior = .none
      defer { PointerLab.close(window) }
      let surface = PointerSurface(frame: CGRect(x: 0, y: 0, width: 100, height: 100))
      let neighbor = PointerSurface(frame: CGRect(x: 100, y: 0, width: 100, height: 100))
      window.contentView?.addSubview(surface)
      window.contentView?.addSubview(neighbor)
      window.orderBack(nil)
      try PointerLab.checkPlacement(window)
      XCTAssertTrue(window.makeFirstResponder(neighbor))
      XCTAssertTrue(window.firstResponder === neighbor)
      let g = FrameGeometry(
        bounds: CGRect(x: 0, y: 0, width: 200, height: 100), width: 400, height: 200)
      let box = try g.pixels(CGRect(x: 0, y: 0, width: 100, height: 100), inset: 2)
      let p = try g.pointer(100, 100, pixel: true, revealed: [box])
      let local = CGPoint(x: p.x, y: 100 - p.y)
      surface.hint.frame = CGRect(x: 4, y: 4, width: 90, height: 18)
      surface.hint.isHidden = true
      surface.addSubview(surface.hint)
      let cursor = try XCTUnwrap(CGEvent(source: nil)?.location)
      let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved)
      let move = try PointerRequest(method: "mouseMove",
        params: base.merging(["x": 250, "y": 500, "relative": true]) { $1 })
      guard case .point(let x, let y) = move.start else { return XCTFail("Missing move point") }
      let location = try g.pointer(x, y, pixel: move.pixel, revealed: [])
      let input = try move.singleEvent(at: location)
      let moved = try XCTUnwrap(NSEvent.mouseEvent(
        with: XCTUnwrap(NSEvent(cgEvent: input)).type,
        location: CGPoint(x: input.location.x, y: 100 - input.location.y), modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
        context: nil, eventNumber: 0, clickCount: 0, pressure: 0))
      XCTAssertTrue(surface.hint.isHidden)
      let receiver = try XCTUnwrap(window.contentView?.hitTest(moved.locationInWindow))
      XCTAssertEqual(moved.type, .mouseMoved)
      receiver.mouseMoved(with: moved)
      XCTAssertFalse(surface.hint.isHidden)
      let types: [NSEvent.EventType] = [
        .leftMouseDown, .leftMouseDragged, .leftMouseUp, .leftMouseDown, .leftMouseUp,
        .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
      ]
      for (index, type) in types.enumerated() {
        let event = try XCTUnwrap(
          NSEvent.mouseEvent(
            with: type, location: local, modifierFlags: [.shift],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
            context: nil, eventNumber: index, clickCount: (3...4).contains(index) ? 2 : 1,
            pressure: 1))
        window.sendEvent(event)
      }
      let stable = CGEvent(source: nil)?.location == cursor
      let quiet = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved) >= idle
      print("Adjacent stable=\(stable) motionIdleMonotonic=\(quiet) target=\(surface.events.count) neighbor=\(neighbor.events.count)")
      XCTAssertTrue(stable)
      XCTAssertEqual(surface.events.map(\.type), types)
      XCTAssertTrue(
        surface.events.allSatisfy {
          $0.window === window && $0.locationInWindow == local && $0.modifierFlags.contains(.shift)
        })
      XCTAssertEqual(surface.events.filter { $0.clickCount == 2 }.count, 2)
      XCTAssertTrue(neighbor.events.isEmpty)
      XCTAssertTrue(window.firstResponder === surface)
    }
  }
}

extension PointerTests {
  func testSingleWheelAndMoveDeliveryNeedExactEvent() throws {
    let original = AXWindowBinding(pid: 42, launched: 12, element: "target", number: 72)
    XCTAssertEqual(try original.trackingNumber(72), 72)
    XCTAssertThrowsError(try original.trackingNumber(73))
    XCTAssertThrowsError(try original.trackingNumber(nil))
    let unmapped = AXWindowBinding(pid: 42, launched: 12, element: "target", number: nil)
    XCTAssertThrowsError(try unmapped.trackingNumber(72))
    for action in ["mouseMove", "scroll"] {
      var r = base.merging(["relative": true, "x": 12, "y": 34]) { $1 }
      if action == "scroll" {
        r["deltaLinesX"] = -3
        r["deltaLinesY"] = 7
      }
      let input = try PointerRequest(method: action, params: r)
      XCTAssertNil(input.press)
      let expected: [CGEventType] = action == "scroll" ? [.mouseMoved, .scrollWheel] : [.mouseMoved]
      for stop in ["before", "lost", "changed", "none"] {
        let tracking = try PointerTracking(input, at: a)
        XCTAssertEqual(tracking.events.map(\.type), expected)
        XCTAssertTrue(tracking.events.allSatisfy { $0.location == a && $0.flags.isEmpty })
        var posted = [CGEvent]()
        let result = tracking.send { receipt, index, markSent in
          if stop == "before" || (stop == "changed" && !posted.isEmpty) { throw Refusal.stale }
          let event = tracking.events[index]
          markSent()
          posted.append(event)
          guard stop != "lost" else { return false }
          receipt.observe(event.type, event)
          return receipt.delivered
        }
        let interrupted = stop == "lost" || (stop == "changed" && action == "scroll")
        XCTAssertEqual(result, stop == "before" ? .refused : interrupted ? .interrupted : .completed)
        XCTAssertEqual(posted.map(\.type), stop == "before" ? [] : interrupted ? [.mouseMoved] : expected)
      }
      let event = try input.singleEvent(at: a)
      for (pid, under, handler) in [(42, 72, 72), (99, 72, 72), (42, 73, 72), (42, 72, 73), (42, 0, 0)] {
        let received = try input.singleEvent(at: a)
        let target = PointerDelivery.Target(pid: 42, window: 72)
        let bound = PointerDelivery(received, target: target)
        received.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        received.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(under))
        received.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(handler))
        // Public setters may leave the window fields of a synthetic wheel
        // at zero. A tag and PID alone must never confirm this receipt.
        let window = received.getIntegerValueField(.mouseEventWindowUnderMousePointer)
        let receiver = received.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent)
        bound.observe(received.type, received)
        XCTAssertEqual(bound.delivered, pid == 42 && window == 72 && receiver == 72)
        let stamped = target.matches(pid: Int64(pid), under: Int64(under), handler: Int64(handler))
        XCTAssertEqual(stamped, pid == 42 && under == 72 && handler == 72)
      }
      if action == "scroll" {
        XCTAssertEqual(event.getIntegerValueField(.scrollWheelEventDeltaAxis1), 7)
        XCTAssertEqual(event.getIntegerValueField(.scrollWheelEventDeltaAxis2), -3)
      } else {
        XCTAssertEqual(event.type, .mouseMoved)
      }
      let delivery = PointerDelivery(event)
      let foreign = try input.singleEvent(at: a)
      delivery.observe(foreign.type, foreign)
      XCTAssertFalse(delivery.delivered)
      delivery.observe(event.type, event)
      XCTAssertTrue(delivery.delivered)
      delivery.observe(event.type, event)
      XCTAssertFalse(delivery.delivered)
      let moved = PointerDelivery(event)
      event.location = b
      moved.observe(event.type, event)
      XCTAssertFalse(moved.delivered)
    }
  }
}
