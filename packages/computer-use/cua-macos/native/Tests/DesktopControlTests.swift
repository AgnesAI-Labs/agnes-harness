import AppKit
import XCTest

@testable import CUAFeatures

// Only XCTest children know these private login paths. No application launch,
// system input, real login stop or test override in the shipping executable.
final class DesktopControlTests: XCTestCase {
  func testReadOnlyAvailabilityNeverTakesOwnershipOrRepairsMarkers() throws {
    let path = try fixture()
    XCTAssertTrue(try LoginLock.inspectAvailability(path: path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: path))
    let owner = try LoginLock.input(path: path)
    defer { withExtendedLifetime(owner) {} }
    XCTAssertThrowsError(try LoginLock(path: path))
    let press = try owner.marker.beginPress()
    XCTAssertFalse(try LoginLock.inspectAvailability(path: path, idle: { false }))
    XCTAssertThrowsError(try owner.marker.snapshot())
    XCTAssertFalse(FileManager.default.fileExists(atPath: path + ".watch"))
    XCTAssertEqual(symlink("/dev/null", path + ".watch"), 0)
    XCTAssertThrowsError(try LoginLock.inspectAvailability(path: path, idle: { true }))
    XCTAssertEqual(unlink(path + ".watch"), 0)
    let watcher = try LoginLock.watching(path)
    try withExtendedLifetime(watcher) {
      XCTAssertFalse(try LoginLock.inspectAvailability(path: path, idle: { true }))
    }
    try owner.marker.endPress(press)
    XCTAssertTrue(try LoginLock.inspectAvailability(path: path))
    XCTAssertEqual(unlink(path), 0)
    XCTAssertEqual(symlink("/dev/null", path), 0)
    XCTAssertThrowsError(try LoginLock.inspectAvailability(path: path))
  }

  func testSchedulerWaitRechecksIdleWithSameTicketBeforeBufferedWork() throws {
    let queue = RequestScheduler()
    let limit = ContinuousClock.now + .seconds(2)
    let a = try queue.enter("a", deadline: limit)
    let buffered = try queue.enqueue("a")
    var trace = [String]()
    for newInput in [true, false] {
      try queue.yieldWhileWaiting(a, deadline: limit) {
        XCTAssertEqual(queue.waiting, 2)
        XCTAssertFalse(queue.pin("a"))
        let b = try queue.enter("b", deadline: limit)
        trace.append("read")
        queue.leave(b)
      }
      // Simulate new input between the off-slot sample and the final check.
      if newInput { continue }
      XCTAssertTrue(queue.pin("a"))
      trace.append("dispatch")
      queue.unpin("a", confirmed: true)
      break
    }
    XCTAssertEqual(trace, ["read", "read", "dispatch"])
    queue.leave(a)
    queue.leave(try queue.enter(buffered, deadline: limit))
    XCTAssertEqual(queue.waiting, 0)
  }

  func testSchedulerWaitRejoinsBehindReadyConnections() throws {
    let queue = RequestScheduler()
    let limit = ContinuousClock.now + .seconds(3)
    let a = try queue.enter("a", deadline: limit)
    defer { queue.leave(a) }
    let read = expectation(description: "waiting reader ran before reentry")
    DispatchQueue.global().async {
      do {
        let b = try queue.enter("b", deadline: limit)
        read.fulfill()
        queue.leave(b)
      } catch { XCTFail("reader failed: \(error)") }
    }
    while queue.waiting == 0 && ContinuousClock.now < limit { usleep(1000) }
    XCTAssertEqual(queue.waiting, 1)
    try queue.yieldWhileWaiting(a, deadline: limit) {}
    wait(for: [read], timeout: 1)
    XCTAssertEqual(queue.waiting, 0)
  }

  func testSchedulerWaitKeepsOriginalDeadlineAndReceiptCapAcrossYields() throws {
    for requestSeconds in [2, 10] {
      var time = ContinuousClock.now
      let queue = RequestScheduler(now: { time })
      let a = try queue.enqueue("a")
      let end = a.received + .seconds(min(requestSeconds, 5))
      time += .milliseconds(500)
      _ = try queue.enter(a, deadline: a.received + .seconds(requestSeconds))
      let later = end + .seconds(10)
      try queue.yieldWhileWaiting(a, deadline: later) { time = end - .milliseconds(1) }
      XCTAssertThrowsError(try queue.yieldWhileWaiting(a, deadline: later) { time = end }) {
        XCTAssertEqual(DiagnosticSession.failureCode($0), "DESKTOP_QUEUE_TIMEOUT")
      }
      XCTAssertEqual(queue.waiting, 0)
      XCTAssertFalse(queue.pin("a"))
      queue.leave(try queue.enter("b", deadline: later))
    }
  }

  func testSchedulerWaitCannotReviveCancelledTicketOrReleaseAnotherOwner() throws {
    let queue = RequestScheduler()
    let limit = ContinuousClock.now + .seconds(2)
    let cancelled = try queue.enter("a", deadline: limit)
    queue.cancel("a")
    XCTAssertThrowsError(try queue.yieldWhileWaiting(cancelled, deadline: limit) { XCTFail() }) {
      XCTAssertTrue($0 is CancellationError)
    }
    let a = try queue.enter("a", deadline: limit)
    var reader: RequestScheduler.Ticket?
    XCTAssertThrowsError(try queue.yieldWhileWaiting(a, deadline: limit) {
      reader = try queue.enter("b", deadline: limit)
      queue.cancel("a")
    }) { XCTAssertTrue($0 is CancellationError) }
    queue.leave(a)
    XCTAssertTrue(queue.pin("b"))
    queue.unpin("b", confirmed: true)
    queue.leave(try XCTUnwrap(reader))
    XCTAssertEqual(queue.waiting, 0)
    queue.leave(try queue.enter("a", deadline: limit))
  }

  func testSchedulerWaitPreservesRefusalsAndDropsReservation() throws {
    let queue = RequestScheduler()
    let limit = ContinuousClock.now + .seconds(2)
    for failure: Error in [Refusal.forbidden, Refusal.stale, UserBusy()] {
      let a = try queue.enter("a", deadline: limit)
      let next = try queue.enqueue("a")
      XCTAssertThrowsError(try queue.yieldWhileWaiting(a, deadline: limit) { throw failure }) {
        XCTAssertEqual(DiagnosticSession.failureCode($0), DiagnosticSession.failureCode(failure))
      }
      XCTAssertEqual(queue.waiting, 1)
      queue.leave(try queue.enter(next, deadline: limit))
    }
    let a = try queue.enter("a", deadline: limit)
    XCTAssertThrowsError(try queue.yieldWhileWaiting(a, deadline: limit) {
      queue.leave(try queue.enter("b", deadline: limit), isolated: true)
    }) { XCTAssertEqual($0 as? Refusal, .unavailable) }
    XCTAssertTrue(queue.unsafe)
    XCTAssertEqual(queue.waiting, 0)
    XCTAssertThrowsError(try queue.enqueue("c"))
  }

  func testSchedulerWaitHonorsCapacityAndNeverDropsPin() throws {
    let queue = RequestScheduler()
    let limit = ContinuousClock.now + .seconds(2)
    let full = try queue.enter("a", deadline: limit)
    for _ in 0..<8 { _ = try queue.enqueue("a") }
    XCTAssertThrowsError(try queue.yieldWhileWaiting(full, deadline: limit) { XCTFail() }) {
      XCTAssertTrue($0 is LeaseBusy)
    }
    XCTAssertEqual(queue.waiting, 8)
    queue.cancel("a")
    let held = try queue.enter("a", deadline: limit)
    XCTAssertTrue(queue.pin("a"))
    XCTAssertThrowsError(try queue.yieldWhileWaiting(held, deadline: limit) { XCTFail() }) {
      XCTAssertTrue($0 is LeaseBusy)
    }
    queue.cancel("a")
    XCTAssertThrowsError(try queue.enter("b", deadline: .now + .milliseconds(20))) {
      XCTAssertTrue($0 is RequestScheduler.Timeout)
    }
    queue.unpin("a", confirmed: true)
    queue.leave(try queue.enter("b", deadline: limit))
    XCTAssertEqual(queue.waiting, 0)
  }

  private func fixture() throws -> String {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
    addTeardownBlock { try FileManager.default.removeItem(at: dir) }
    return dir.appendingPathComponent("login").path
  }

  func testStopDuringClipboardRecheckPreventsTemporaryPublication() throws {
    // Keep the executor socket alive, as if its process had been suspended.
    let path = try fixture()
    let control = try DesktopControl(loginPath: path)
    let stop = try DesktopControl(loginPath: path)
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("original", forType: .string))
    let count = board.changeCount
    var pair: [Int32] = [-1, -1]
    try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
    let client = try WatchLink(pair[0])
    let server = try WatchLink(pair[1])
    XCTAssertTrue(client.send(Data("temporary".utf8) + Data([0])))
    XCTAssertThrowsError(
      try ClipboardWatch.serve(
        server, current: { control.current },
        recheck: {
          (try? stop.stopAll().controlEpoch) == 1
        }
      ) {
        XCTAssertTrue(client.send(Data([2])))
        return try Clipboard(board)
      })
    XCTAssertFalse(control.current)
    XCTAssertEqual(board.changeCount, count)
    XCTAssertEqual(board.string(forType: .string), "original")
  }

  func testStopAfterPublicationDoesNotWaitForExecutorDisconnect() throws {
    let path = try fixture()
    let control = try DesktopControl(loginPath: path)
    let stop = try DesktopControl(loginPath: path)
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("original", forType: .string))
    var pair: [Int32] = [-1, -1]
    try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
    let client = try WatchLink(pair[0])
    let server = try WatchLink(pair[1])
    let done = expectation(description: "cleanup on open socket")
    DispatchQueue.global().async {
      defer { done.fulfill() }
      XCTAssertEqual(client.read(1500), Data([1]))
      XCTAssertTrue(client.send(Data("temporary".utf8) + Data([0])))
      XCTAssertEqual(client.read(1500), Data([2]))
      XCTAssertTrue(client.send(Data([2])))
      XCTAssertEqual(client.read(1500), Data([3]))
      XCTAssertEqual(try? stop.stopAll().controlEpoch, 1)
      // Earlier than the clipboard owner's 1200 ms idle timeout.
      XCTAssertEqual(client.read(900), Data([Clipboard.Cleanup.restored.rawValue]))
    }
    try ClipboardWatch.serve(server, current: { control.current }) { try Clipboard(board) }
    wait(for: [done], timeout: 2)
    XCTAssertEqual(board.string(forType: .string), "original")
  }

  func testStopAfterClearRestoresBackupWithoutPublishing() throws {
    let path = try fixture()
    let control = try DesktopControl(loginPath: path)
    let stop = try DesktopControl(loginPath: path)
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("original", forType: .string))
    let count = board.changeCount
    let clipboard = try Clipboard(board)
    XCTAssertThrowsError(try clipboard.publish("temporary", valid: {
      if board.changeCount != count { _ = try? stop.stopAll() }
      return control.current
    }, beforeClear: {}))
    XCTAssertFalse(control.current)
    XCTAssertNil(board.string(forType: .string))
    XCTAssertNotNil(board.data(forType: Clipboard.owner))
    XCTAssertEqual(clipboard.finish(), .restored)
    XCTAssertNil(board.data(forType: Clipboard.owner))
    XCTAssertEqual(board.string(forType: .string), "original")
  }

  func testSessionStopCannotAdvanceDesktopOrCancelOtherLease() throws {
    let path = try fixture()
    let a = try DesktopControl(loginPath: path)
    let b = try DesktopControl(loginPath: path)
    let first = SessionFence(desktopControl: a, activity: { 0 })
    let second = SessionFence(desktopControl: b, activity: { 0 })
    try first.open("first", 0)
    XCTAssertThrowsError(try first.stop("second", epoch: 1))
    _ = try first.stop("first", epoch: 1)
    _ = try first.stop("first", epoch: nil)
    try second.open("second", 0)
    try second.dispatch("second", epoch: 0, action: "write", activity: 0) {
      try second.checkDispatch("second", epoch: 0, action: "write", activity: 0)
      let receipt = try a.stopAll()
      XCTAssertEqual(receipt.controlEpoch, 1)
      XCTAssertEqual(receipt.outcome, "unknown")
      XCTAssertThrowsError(
        try second.checkDispatch("second", epoch: 0, action: "write", activity: 0))
    }
    XCTAssertThrowsError(try first.open("queued", 1))
    XCTAssertThrowsError(try second.heartbeat())
    XCTAssertThrowsError(try DesktopControl(loginPath: path, expected: a.stamp))
    let refreshed = try DesktopControl(loginPath: path)
    let next = SessionFence(desktopControl: refreshed)
    XCTAssertThrowsError(try next.open("replay", 0))
    try next.open("fresh", 1)
    XCTAssertEqual(try b.stopAll().controlEpoch, 2)
    XCTAssertThrowsError(try next.check("fresh"))
  }

  func testStopWhileFinalGuardIsBlockedDropsQueuedWrite() throws {
    let path = try fixture()
    let control = try DesktopControl(loginPath: path)
    let fence = SessionFence(desktopControl: control, activity: { 0 })
    try fence.open("lease", 0)
    let entered = DispatchSemaphore(value: 0)
    let resume = DispatchSemaphore(value: 0)
    let done = expectation(description: "retired")
    DispatchQueue.global().async {
      defer { done.fulfill() }
      do {
        try fence.guarding(activity: 0, {
          entered.signal()
          _ = resume.wait(timeout: .now() + 3)
        }) {
          try fence.dispatch("lease", epoch: 0, action: "queued", activity: 0) { XCTFail() }
        }
        XCTFail("queued operation survived stop")
      } catch {}
    }
    XCTAssertEqual(entered.wait(timeout: .now() + 1), .success)
    XCTAssertEqual(try control.stopAll().cleanup, "clear")
    resume.signal()
    wait(for: [done], timeout: 1)
  }

  func testSuspendedBindingCannotBlockStopOrReopenOldEpoch() throws {
    let path = try fixture()
    let stop = try DesktopControl(loginPath: path)
    let fd = open(path + ".control", O_RDWR)
    try demand(fd >= 0)
    defer { close(fd) }
    try demand(flock(fd, LOCK_EX | LOCK_NB) == 0)
    let receipt = try stop.stopAll()
    XCTAssertEqual(receipt.controlEpoch, 1)
    XCTAssertFalse(stop.current)
    let new = try DesktopControl(loginPath: path)
    XCTAssertThrowsError(try DesktopControl(loginPath: path, expected: new.stamp))
    try demand(flock(fd, LOCK_UN) == 0)
    XCTAssertThrowsError(try DesktopControl(loginPath: path, expected: stop.stamp))
    XCTAssertTrue(try DesktopControl(loginPath: path, expected: new.stamp).current)
  }

  func testBusyOwnerCannotYieldClearOnTimeout() throws {
    let path = try fixture()
    let holder = try LoginLock(path: path)
    let stop = try DesktopControl(loginPath: path)
    try withExtendedLifetime(holder) {
      let result = try stop.stopAll()
      XCTAssertTrue(result.stopped)
      XCTAssertTrue(result.isolated)
      XCTAssertEqual(result.cleanup, "unknown")
      XCTAssertThrowsError(try LoginLock(path: path))
      XCTAssertFalse(stop.current)
    }
  }

  func testAdmissionRejectsCorruptStateAndConcurrentStop() throws {
    let path = try fixture()
    let file = URL(fileURLWithPath: path)
    for bytes in [Data([1]), Data(repeating: 0, count: 17), Data(repeating: 1, count: 18)] {
      try bytes.write(to: file)
      XCTAssertThrowsError(try LoginLock.input(path: path, idle: { true }))
      XCTAssertEqual(try Data(contentsOf: file), bytes)
    }
    let interrupted = Data(repeating: 1, count: 17)
    try interrupted.write(to: file)
    let control = try DesktopControl(loginPath: path)
    let stop = open(path + ".control", O_RDWR)
    try demand(stop >= 0)
    defer { close(stop) }
    try demand(flock(stop, LOCK_SH | LOCK_NB) == 0)
    XCTAssertThrowsError(try LoginLock.input(path: path, idle: { true }))
    XCTAssertEqual(try Data(contentsOf: file), interrupted)
    XCTAssertTrue(control.current)
  }

  func testReplacementCannotRevivePinnedGeneration() throws {
    let path = try fixture()
    let old = try DesktopControl(loginPath: path)
    try FileManager.default.moveItem(atPath: path + ".control", toPath: path + ".old")
    XCTAssertThrowsError(try DesktopControl(loginPath: path, expected: old.stamp))
    XCTAssertFalse(old.current)
    try FileManager.default.removeItem(atPath: path + ".control")
    try FileManager.default.createSymbolicLink(atPath: path + ".control", withDestinationPath: path + ".old")
    XCTAssertThrowsError(try DesktopControl(loginPath: path))
  }

  private func worker(_ path: String, _ mode: String) throws {
    let control = try DesktopControl(loginPath: path)
    let fence = SessionFence(desktopControl: control, activity: { 0 })
    let timer = control.watch {
      fence.invalidate()
      fence.keys.drain()
      _exit(41)
    }
    defer { timer.cancel() }
    let ready = { try! Data().write(to: URL(fileURLWithPath: path + mode)) }
    if mode == "pending" {
      ready()
      sleep(5)
      _exit(42)
    }
    let lock = try LoginLock(path: path)
    defer { withExtendedLifetime(lock) {} }
    try fence.protectKeys(lock.marker)
    try fence.open("lease", 0)
    let owner = KeyGuardian.Owner(lease: "lease", action: "press", epoch: 0)
    try fence.dispatch("lease", epoch: 0, action: "press", activity: 0) {
      _ = fence.keys.gesture(
        owner, hold: 1000, marker: lock.marker,
        alive: { fence.holding(owner, activity: 0) },
        down: {
          ready()
          if mode == "died" { kill(getpid(), SIGKILL) }
        },
        release: {
          try! Data().write(to: URL(fileURLWithPath: path + ".up"))
          return mode == "confirmed"
        })
    }
    sleep(5)
    _exit(42)
  }

  private func start(_ path: String, _ mode: String) throws -> Process {
    let child = Process()
    child.executableURL = Bundle.main.executableURL
    child.arguments = [
      "-XCTest", "DesktopRuntimeTests.DesktopControlTests/testCrossProcessStop",
      Bundle(for: DesktopControlTests.self).bundlePath,
    ]
    child.environment = ["AGH_HOME": path + mode + ".home", "TEST_LOGIN": path, "TEST_MODE": mode]
    child.standardOutput = FileHandle.nullDevice
    try child.run()
    let limit = ContinuousClock.now + .seconds(3)
    while !FileManager.default.fileExists(atPath: path + mode) {
      if !child.isRunning || ContinuousClock.now >= limit {
        child.waitUntilExit()
        throw Refusal.unavailable
      }
      usleep(1000)
    }
    return child
  }

  func testCrossProcessStop() throws {
    let env = ProcessInfo.processInfo.environment
    if let path = env["TEST_LOGIN"], let mode = env["TEST_MODE"] {
      return try worker(path, mode)
    }
    for mode in ["confirmed", "unconfirmed", "died"] {
      let path = try fixture()
      let control = try DesktopControl(loginPath: path)
      let waiting = try start(path, "pending")
      defer { waiting.waitUntilExit() }
      let writer = try start(path, mode)
      defer { writer.waitUntilExit() }
      if mode == "died" {
        writer.waitUntilExit()
        XCTAssertEqual(writer.terminationStatus, SIGKILL)
      } else {
        XCTAssertThrowsError(try LoginLock(path: path))
      }
      let result = try control.stopAll()
      waiting.waitUntilExit()
      writer.waitUntilExit()
      XCTAssertEqual(waiting.terminationStatus, 41)
      if mode != "died" { XCTAssertEqual(writer.terminationStatus, 41) }
      XCTAssertEqual(FileManager.default.fileExists(atPath: path + ".up"), mode != "died")
      XCTAssertTrue(result.stopped)
      XCTAssertEqual(result.cleanup, mode == "confirmed" ? "clear" : "unknown")
      XCTAssertEqual(result.isolated, mode != "confirmed")
      do {
        let next = try LoginLock(path: path)
        defer { withExtendedLifetime(next) {} }
        let fence = SessionFence()
        if result.isolated {
          XCTAssertThrowsError(try fence.protectKeys(next.marker))
          XCTAssertThrowsError(try LoginLock.input(path: path, idle: { true }))
        } else {
          try fence.protectKeys(next.marker)
        }
      }
      if result.isolated {
        let interrupted = try Data(contentsOf: URL(fileURLWithPath: path))
        XCTAssertThrowsError(try LoginLock.input(path: path, idle: { false }))
        do {
          let watcher = try LoginLock.watching(path)
          defer { withExtendedLifetime(watcher) {} }
          XCTAssertThrowsError(try LoginLock.input(path: path, idle: { true }))
        }
        do {
          let probe = try LoginLock(path: path)
          defer { withExtendedLifetime(probe) {} }
          XCTAssertTrue(try LoginLock.inspectAvailability(path: path, idle: { true }))
          XCTAssertFalse(try LoginLock.inspectAvailability(path: path, idle: { false }))
          XCTAssertThrowsError(try probe.marker.snapshot())
        }
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path)), interrupted)
        let fresh = try LoginLock.input(path: path, idle: { true })
        try withExtendedLifetime(fresh) {
          try SessionFence().protectKeys(fresh.marker)
          XCTAssertEqual(try fresh.marker.snapshot().count, 16)
          XCTAssertThrowsError(try fresh.marker.validate(interrupted.prefix(16)))
        }
        XCTAssertFalse(control.current)
      }
    }
  }
}
