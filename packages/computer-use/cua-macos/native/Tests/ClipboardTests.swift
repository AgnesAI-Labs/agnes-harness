import AppKit
import XCTest

@testable import CUAFeatures

final class ClipboardTests: XCTestCase {
  func testChangedBinaryFlavorDuringHandshakeIsNotOverwrittenOrRetried() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let binary = NSPasteboard.PasteboardType("org.example.binary")
    board.clearContents()
    XCTAssertTrue(board.setString("unchanged", forType: .string))
    let original = Data(repeating: 1, count: 128)
    let replacement = Data(repeating: 2, count: 128)
    XCTAssertTrue(board.setData(original, forType: binary))
    XCTAssertEqual(board.pasteboardItems?.first?.data(forType: binary), original)
    let count = board.changeCount
    let child = peer(board)
    let watch = try ClipboardWatch(child: child)
    var checks = 0
    XCTAssertThrowsError(
      try watch.begin("temporary") {
        checks += 1
        if checks == 2 {
          XCTAssertTrue(board.setData(replacement, forType: binary))
          XCTAssertEqual(board.data(forType: binary), replacement)
          XCTAssertEqual(board.changeCount, count)
        }
      })
    XCTAssertEqual(checks, 2)
    XCTAssertFalse(watch.owned())
    XCTAssertEqual(watch.finish(), .superseded)
    child.waitUntilExit()
    XCTAssertEqual(child.terminationStatus, 0)
    XCTAssertEqual(board.changeCount, count)
    XCTAssertEqual(board.string(forType: .string), "unchanged")
    XCTAssertEqual(board.data(forType: binary), replacement)
  }

  func testUserCopyDuringFinalValidationWinsBeforeAndAfterClear() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    for afterClear in [false, true] {
      board.clearContents()
      XCTAssertTrue(board.setString("prior", forType: .string))
      let initial = board.changeCount
      let transaction = try Clipboard(board)
      XCTAssertThrowsError(try transaction.publish("草稿\n第二行", valid: {
        if (board.changeCount != initial) == afterClear {
          // The current owner can change data without incrementing changeCount.
          XCTAssertTrue(board.setString("new copy", forType: .string))
        }
        return true
      }, beforeClear: {}))
      XCTAssertFalse(transaction.owns)
      XCTAssertEqual(transaction.finish(), .superseded)
      XCTAssertEqual(board.changeCount, initial + (afterClear ? 1 : 0))
      XCTAssertEqual(board.string(forType: .string), "new copy")
    }
  }

  func testAddedFlavorAfterPublicationPreventsRestore() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("prior", forType: .string))
    let transaction = try Clipboard(board)
    try transaction.publish("temporary")
    let count = board.changeCount
    let binary = NSPasteboard.PasteboardType("org.example.added")
    let bytes = Data([0, 2, 255])
    XCTAssertTrue(board.setData(bytes, forType: binary))
    XCTAssertEqual(board.changeCount, count)
    XCTAssertEqual(transaction.finish(), .superseded)
    XCTAssertFalse(transaction.owns)
    XCTAssertEqual(board.changeCount, count)
    XCTAssertEqual(board.data(forType: binary), bytes)
  }

  func testLostOwnershipCannotBeRegainedByRecreatingPublishedBytes() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("original", forType: .string))
    let transaction = try Clipboard(board)
    try transaction.publish("temporary")
    let count = board.changeCount
    XCTAssertTrue(board.setString("changed", forType: .string))
    XCTAssertFalse(transaction.owns)
    XCTAssertTrue(board.setString("temporary", forType: .string))
    XCTAssertFalse(transaction.owns)
    XCTAssertEqual(transaction.finish(), .superseded)
    XCTAssertEqual(transaction.finish(), .superseded)
    XCTAssertEqual(board.changeCount, count)
    XCTAssertEqual(board.string(forType: .string), "temporary")
  }

  func testRevocationConsumesAttemptWithoutClearingOrRetrying() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("original", forType: .string))
    let transaction = try Clipboard(board)
    let count = board.changeCount
    XCTAssertThrowsError(try transaction.publish("temporary") { throw Refusal.forbidden })
    XCTAssertThrowsError(try transaction.publish("temporary") { XCTFail("retried") })
    XCTAssertFalse(transaction.owns)
    XCTAssertEqual(transaction.finish(), .restored)
    let disconnected = try Clipboard(board)
    XCTAssertThrowsError(try disconnected.publish("temporary", valid: { false }, beforeClear: {}))
    XCTAssertFalse(disconnected.owns)
    XCTAssertEqual(disconnected.finish(), .restored)
    XCTAssertEqual(board.changeCount, count)
    XCTAssertEqual(board.string(forType: .string), "original")
  }

  func testConditionalRestoreAndGeneration() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let binary = NSPasteboard.PasteboardType("org.example.test-binary")
    let rich = NSPasteboardItem()
    let more = NSPasteboardItem()
    rich.setString("prior", forType: .string)
    rich.setData(Data([0, 4, 255]), forType: binary)
    more.setString("second", forType: .string)
    board.clearContents()
    XCTAssertTrue(board.writeObjects([rich, more]))
    let first = try Clipboard(board)
    try first.publish("草稿\n👩🏽‍💻")
    XCTAssertTrue(first.owns)
    XCTAssertNil(board.data(forType: .html))
    XCTAssertEqual(board.string(forType: .string), "草稿\n👩🏽‍💻")
    XCTAssertEqual(first.finish(), .restored)
    XCTAssertEqual(
      board.pasteboardItems?.compactMap { $0.string(forType: .string) }, ["prior", "second"])
    XCTAssertEqual(board.data(forType: binary), Data([0, 4, 255]))
    let stale = try Clipboard(board)
    board.clearContents()
    board.setString("new", forType: .string)
    let count = board.changeCount
    XCTAssertThrowsError(try stale.publish("draft"))
    XCTAssertEqual(stale.finish(), .restored)
    XCTAssertEqual(board.changeCount, count)
    XCTAssertEqual(board.string(forType: .string), "new")
    let next = try Clipboard(board)
    try next.publish("draft")
    let token = try XCTUnwrap(board.data(forType: Clipboard.owner))
    board.clearContents()
    board.setString("draft", forType: .string)
    board.setData(token, forType: Clipboard.owner)
    XCTAssertFalse(next.owns)
    XCTAssertEqual(next.finish(), .superseded)
    XCTAssertEqual(board.string(forType: .string), "draft")
  }

  @MainActor
  func testIsolatedEditorConsumesOnlyTheTemporaryPlainText() throws {
    _ = NSApplication.shared
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 320, height: 140),
      styleMask: .borderless, backing: .buffered, defer: true)
    let editor = NSTextView(frame: window.contentView!.bounds)
    editor.isRichText = false
    window.contentView = editor
    editor.string = "a😀"
    editor.setSelectedRange(NSRange(location: 1, length: 0))
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    board.setString("original", forType: .string)
    let stale = try Clipboard(board)
    board.setString("replacement", forType: .string)
    XCTAssertThrowsError(try stale.publish("body"))
    let transaction = try Clipboard(board)
    try transaction.publish("中\n文")
    XCTAssertTrue(editor.readSelection(from: board))
    XCTAssertEqual(editor.string, "a中\n文😀")
    XCTAssertEqual(editor.selectedRange(), NSRange(location: 4, length: 0))
    XCTAssertEqual(transaction.finish(), .restored)
    XCTAssertEqual(board.string(forType: .string), "replacement")
  }

  func testMissingOwnershipAndUnsafeBackups() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let original = try Clipboard(board)
    try original.publish("draft")
    let count = board.changeCount
    board.setData(Data([9]), forType: Clipboard.owner)
    XCTAssertEqual(board.changeCount, count)
    XCTAssertFalse(original.owns)
    XCTAssertEqual(original.finish(), .failed)
    XCTAssertEqual(board.changeCount, count)
    for type in [
      Clipboard.owner, NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"), .rtf,
    ] {
      board.clearContents()
      board.setData(Data(repeating: 1, count: type == .rtf ? 1_048_577 : 8), forType: type)
      let before = board.changeCount
      XCTAssertThrowsError(try Clipboard(board))
      XCTAssertEqual(board.changeCount, before)
    }
  }

  func testInvalidRequestsNeverOpenClipboard() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let count = board.changeCount
    var reads = 0
    let paste: Object = ["appHandle": "a", "windowId": "t", "text": "draft", "format": "text"]
    XCTAssertNoThrow(try signedCall("paste", paste))
    for field in ["action", "content", "textRef", "target", "observation", "interaction"] {
      XCTAssertThrowsError(try signedCall("paste", paste.merging([field: "injected"]) { $1 }))
    }
    for key in ["v", "V", "Insert"] {
      XCTAssertThrowsError(try Shortcut(params: ["appHandle": "a", "key": key, "modifiers": ["command"]]))
    }
    for body in ["", "\t", "a\0b", "中\n" + String(repeating: "a", count: 4093), "断开\n前"] {
      var pair: [Int32] = [-1, -1]
      try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
      let client = try WatchLink(pair[0])
      let server = try WatchLink(pair[1])
      XCTAssertTrue(client.send(Data(body.utf8) + Data([0])))
      // Even a well-formed payload cannot authorize a snapshot after EOF.
      if body == "断开\n前" { client.end() }
      XCTAssertThrowsError(
        try ClipboardWatch.serve(server, current: { true }) {
          reads += 1
          return try Clipboard(board)
        })
      XCTAssertEqual(client.read(100), Data([1]))
      XCTAssertEqual(client.read(100), Data([Clipboard.Cleanup.restored.rawValue]))
    }
    XCTAssertEqual(reads, 0)
    XCTAssertEqual(board.changeCount, count)
  }

  func testPermissionLossAfterPublicationRestoresWithoutAcknowledgingOwnership() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("prior", forType: .string))
    let initial = board.changeCount
    var pair: [Int32] = [-1, -1]
    try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
    let client = try WatchLink(pair[0])
    let server = try WatchLink(pair[1])
    XCTAssertTrue(client.send(Data("正文\n第二行".utf8) + Data([0])))
    try ClipboardWatch.serve(
      server, current: { true }, recheck: { board.changeCount == initial }
    ) {
      XCTAssertTrue(client.send(Data([2])))
      return try Clipboard(board)
    }
    XCTAssertEqual(client.read(100), Data([1]))
    XCTAssertEqual(client.read(100), Data([2]))
    XCTAssertEqual(client.read(100), Data([Clipboard.Cleanup.restored.rawValue]))
    XCTAssertEqual(board.changeCount, initial + 2)
    XCTAssertEqual(board.string(forType: .string), "prior")
  }

  func testOnePairAndExactCaret() throws {
    let (down, up) = try KeyStroke(code: 9, flags: .maskCommand).events()
    XCTAssertEqual(down.flags, [.maskCommand])
    XCTAssertEqual(up.flags, down.flags)
    XCTAssertEqual(up.type, .keyUp)
    XCTAssertEqual(try TextWrite.inserting("中\n文", into: "a😀", at: 1, multiline: true), "a中\n文😀")
    XCTAssertThrowsError(try TextWrite.inserting("中", into: "a😀", at: 2, multiline: true))
    XCTAssertThrowsError(try TextWrite.inserting("中\n文", into: "a😀", at: 1))
  }

  private func peer(_ board: NSPasteboard) -> Process {
    let child = KeyWatchTests.peer()
    child.arguments = [
      "-XCTest", "DesktopRuntimeTests.ClipboardTests/testPrivatePeer",
      Bundle(for: ClipboardTests.self).bundlePath,
    ]
    child.environment = ["AGH_TEST_BOARD": board.name.rawValue]
    return child
  }

  func testClipboardLeaseIsSeparateAndExclusive() throws {
    let lock = try LoginLock(clipboard: true)
    try withExtendedLifetime(lock) {
      XCTAssertTrue(lock.current)
      XCTAssertThrowsError(try LoginLock(clipboard: true))
    }
  }

  func testReadbackDeadlineAndRevocation() throws {
    let start = ContinuousClock.now
    var elapsed = Duration.zero
    let clock = PasteConsumption.Clock(now: { start + elapsed }, pause: { elapsed += $0 })
    var reads = 0
    var allowed = true
    XCTAssertEqual(
      PasteConsumption.wait(deadline: start, clock: clock, live: { allowed }) {
        reads += 1
        return true
      }, .interrupted)
    XCTAssertEqual(reads, 0)
    XCTAssertEqual(
      PasteConsumption.wait(deadline: start + .seconds(1), clock: clock, live: { allowed }) {
        reads += 1
        allowed = false
        return true
      }, .interrupted)
    XCTAssertEqual(reads, 1)
    XCTAssertEqual(
      PasteConsumption.wait(deadline: start + .seconds(1), clock: clock, live: { true }) {
        throw Refusal.stale
      }, .interrupted)
    XCTAssertEqual(
      PasteConsumption.wait(deadline: start + .seconds(1), clock: clock, live: { true }) {
        reads += 1
        return reads == 3
      }, .completed)
    elapsed = .zero
    XCTAssertEqual(PasteConsumption.wait(deadline: start + .seconds(2), clock: clock,
      live: { true }, read: { false }), .interrupted)
    XCTAssertEqual(elapsed, .milliseconds(500))
    elapsed = .zero
    XCTAssertEqual(PasteConsumption.wait(deadline: start + .milliseconds(7), clock: clock,
      live: { true }, read: { false }), .interrupted)
    XCTAssertEqual(elapsed, .milliseconds(7))
  }

  // No pasteboard, event or process. The owner alone decides whether to restore.
  private final class SimulatedPaste: ClipboardTransaction {
    var elapsed = Duration.zero
    var active = true
    var generation = 0
    var marker = false
    var text = "old"
    var sends = 0
    var finishes = 0
    var checkingOwnership: () -> Void = {}
    var stopped = false
    var isolated = false
    var owned: Bool { generation == 1 && marker && text == "temporary" }
    var owns: Bool {
      let acknowledgement = owned
      checkingOwnership()
      return acknowledgement
    }

    func publish(_ content: String, valid: () -> Bool, beforeClear: () throws -> Void) throws {
      try beforeClear()
      guard valid() else { throw Refusal.stale }
      generation = 1
      marker = true
      text = content
    }

    func finish() -> Clipboard.Cleanup {
      finishes += 1
      guard owned else { return generation == 0 ? .restored : .superseded }
      text = "old"
      marker = false
      return .restored
    }

    func run(deadline: Duration = .seconds(4), validate: () throws -> Void = {}, backup: () -> Void = {},
      publish: () throws -> Void = {}, afterPublish: () -> Void = {},
      send: () throws -> KeyGuardian.Result = { .completed }, read: () throws -> Bool = { true },
      cleanup: () -> Void = {}, failed: Bool = false
    ) -> PastePlan.Receipt {
      let start = ContinuousClock.now
      let clock = PasteConsumption.Clock(now: { start + self.elapsed }, pause: { self.elapsed += $0 })
      return PastePlan.run(deadline: start + deadline, clock: clock, live: { active }, validate: validate,
        publish: { check in
          try check()
          backup()
          try check()
          try publish()
          generation = 1
          marker = true
          text = "temporary"
          afterPublish()
        }, owned: { owns }, send: {
          sends += 1
          return try send()
        }, read: read, finish: {
          cleanup()
          if failed { finishes += 1; return .failed }
          return finish()
        }, takeover: { stopped = true }, isolate: { isolated = true })
    }
  }

  func testWatcherKeepsCleanupExclusiveAcrossRevocationAndDisconnect() throws {
    enum Exit { case busy, disconnected, revoked, lostLock, userCopy, permissionDuringCheck }
    for exit in [Exit.busy, .disconnected, .revoked, .lostLock, .userCopy, .permissionDuringCheck] {
      let board = SimulatedPaste()
      var exclusive = exit != .busy
      var permitted = true
      var replies = [UInt8]()
      var snapshots = 0
      var checking = false
      board.checkingOwnership = {
        if checking && exit == .permissionDuringCheck { permitted = false }
      }
      do {
        try ClipboardWatch.serve(send: { data in
          replies.append(contentsOf: data)
          return true
        }, read: { timeout, limit in
          if timeout == 0 { return nil }
          if limit > 1 { return Data("temporary\0".utf8) }
          if board.generation == 0 { return Data([2]) }
          if checking { return Data() }
          checking = true
          switch exit {
          case .busy: XCTFail("Busy watcher reached publication")
          case .disconnected: return Data()
          case .revoked: board.active = false
          case .lostLock: exclusive = false
          case .userCopy: board.generation += 1; board.text = "new"
          case .permissionDuringCheck: break
          }
          return Data([3])
        }, pump: {}, current: { board.active }, exclusive: { exclusive }, recheck: { permitted }) {
          snapshots += 1
          return board
        }
      } catch Refusal.stale where exit == .busy {}
      if exit == .busy {
        XCTAssertFalse(replies.contains(1))
        XCTAssertEqual(snapshots, 0)
        continue
      }
      let expected: Clipboard.Cleanup = exit == .lostLock ? .failed : (exit == .userCopy ? .superseded : .restored)
      XCTAssertEqual(replies, [1, 2, 3, expected.rawValue], "\(exit)")
      XCTAssertEqual(board.finishes, exit == .lostLock ? 0 : 1, "\(exit)")
      XCTAssertEqual(board.text, exit == .lostLock ? "temporary" : (exit == .userCopy ? "new" : "old"), "\(exit)")
    }
  }

  func testMenuPasteKeepsTheOriginalCommandAndStopsOnFocusOrPointerChanges() throws {
    let context = PasteMenuState(pid: 42, launched: 12, point: CGPoint(x: 4, y: 6))
    for outcome in ["ok", "menu", "focus", "pointer", "restart", "busy", "unknown", "ignored"] {
      let board = SimulatedPaste()
      var presses = [Int]()
      var current = context
      let result = board.run(validate: {
        if board.generation == 1 && outcome == "menu" { throw Refusal.stale }
      }, send: {
        context.perform(7, current: { current }, ready: { outcome != "busy" }, press: {
          presses.append($0)
          if outcome == "focus" { current = .init(pid: 43, launched: 12, point: context.point) }
          if outcome == "restart" { current = .init(pid: 42, launched: 13, point: context.point) }
          if outcome == "pointer" { current = .init(pid: 42, launched: 12, point: .zero) }
          return outcome == "unknown" ? .cannotComplete : .success
        })
      }, read: { outcome != "ignored" })
      XCTAssertEqual(result.result, outcome == "ok" ? .completed : .interrupted, outcome)
      XCTAssertEqual(presses, ["menu", "busy"].contains(outcome) ? [] : [7], outcome)
      XCTAssertEqual(result.cleanup, .restored)
      XCTAssertEqual(board.text, "old")
    }
  }

  func testPasteWaitsForTheOriginalEditorAndFinalizesOnce() {
    let delayed = SimulatedPaste()
    let success = delayed.run(read: { delayed.elapsed >= .milliseconds(750) })
    XCTAssertEqual(success.result, .completed)
    XCTAssertEqual(success.consumption, .completed)
    XCTAssertEqual(success.cleanup, .restored)
    XCTAssertEqual(delayed.text, "old")
    XCTAssertEqual(delayed.sends, 1)
    XCTAssertEqual(delayed.finishes, 1)

    for budget in [Duration.milliseconds(37), .seconds(3)] {
      let unread = SimulatedPaste()
      let receipt = unread.run(deadline: budget, read: { false })
      XCTAssertEqual(unread.elapsed, min(budget, .seconds(1)))
      XCTAssertEqual(receipt.dispatch, .completed)
      XCTAssertEqual(receipt.consumption, .interrupted)
      XCTAssertEqual(receipt.result, .interrupted)
      XCTAssertEqual(receipt.cleanup, .restored)
      XCTAssertEqual(unread.sends, 1)
      XCTAssertEqual(unread.finishes, 1)
      XCTAssertEqual(unread.text, "old")
    }
    let late = SimulatedPaste()
    XCTAssertEqual(late.run(read: {
      late.elapsed = .seconds(1)
      return true
    }).result, .interrupted)
    XCTAssertEqual(late.sends, 1)

    // An ownership acknowledgement can block while the executor is
    // revoked. Neither a new read nor a successful read receipt may escape.
    for afterRead in [false, true] {
      let board = SimulatedPaste()
      var reads = 0
      board.checkingOwnership = {
        if board.sends == 1 && (!afterRead || reads > 0) { board.active = false }
      }
      let revoked = board.run(read: { reads += 1; return true })
      board.checkingOwnership = {}
      XCTAssertEqual(reads, afterRead ? 1 : 0)
      XCTAssertEqual(revoked.dispatch, .completed)
      XCTAssertEqual(revoked.consumption, .interrupted)
      XCTAssertEqual(revoked.cleanup, .restored)
      XCTAssertEqual(revoked.result, .interrupted)
      XCTAssertEqual(board.text, "old")
      XCTAssertEqual(board.finishes, 1)
    }
  }

  func testPastePreservesExternalEditsAndReportsCleanupSeparately() {
    let replaced = SimulatedPaste()
    let prior = replaced.run(afterPublish: {
      replaced.text = "user copy"
      replaced.generation += 1
    })
    XCTAssertEqual(prior.cleanup, .superseded)
    XCTAssertEqual(replaced.sends, 0)
    XCTAssertEqual(replaced.text, "user copy")
    XCTAssertEqual(replaced.finishes, 1)
    for duringRead in [true, false] {
      let board = SimulatedPaste()
      let receipt = board.run(read: {
        if duringRead {
          board.generation += 1
          board.text = "new"
        }
        return true
      }, cleanup: {
        if !duringRead { board.marker = false }
      })
      XCTAssertEqual(board.text, duringRead ? "new" : "temporary")
      XCTAssertEqual(receipt.dispatch, .completed)
      XCTAssertEqual(receipt.consumption, duringRead ? .interrupted : .completed)
      XCTAssertEqual(receipt.cleanup, .superseded)
      XCTAssertEqual(receipt.result, .interrupted)
      XCTAssertTrue(board.stopped)
      XCTAssertFalse(board.isolated)
      XCTAssertEqual(board.finishes, 1)
    }
    let failed = SimulatedPaste()
    let receipt = failed.run(failed: true)
    XCTAssertEqual(receipt.dispatch, .completed)
    XCTAssertEqual(receipt.consumption, .completed)
    XCTAssertEqual(receipt.cleanup, .failed)
    XCTAssertEqual(receipt.result, .isolated)
    XCTAssertTrue(failed.isolated)
    XCTAssertEqual(failed.finishes, 1)
  }

  func testPasteRefusesBeforeDispatchAndAlwaysSettles() {
    let changed = SimulatedPaste()
    var sameDocument = true
    let beforeClear = changed.run(validate: {
      guard sameDocument else { throw Refusal.stale }
    }, backup: { sameDocument = false })
    XCTAssertEqual(beforeClear.publication, .notPublished)
    XCTAssertEqual(beforeClear.result, .refused)
    XCTAssertEqual(changed.generation, 0)
    XCTAssertEqual(changed.sends, 0)

    let slow = SimulatedPaste()
    let timedOut = slow.run(deadline: .milliseconds(10), backup: { slow.elapsed = .milliseconds(10) })
    XCTAssertEqual(timedOut.publication, .notPublished)
    XCTAssertEqual(slow.generation, 0)
    XCTAssertEqual(slow.sends, 0)

    let copy = SimulatedPaste()
    let atDispatch = copy.run(validate: {
      if copy.generation == 1 {
        copy.generation += 1
        copy.text = "user copy"
      }
    })
    XCTAssertEqual(atDispatch.publication, .published)
    XCTAssertEqual(atDispatch.dispatch, .refused)
    XCTAssertEqual(atDispatch.cleanup, .superseded)
    XCTAssertEqual(copy.sends, 0)
    XCTAssertEqual(copy.text, "user copy")

    let rejected = SimulatedPaste()
    let prior = rejected.run(publish: { throw Refusal.forbidden })
    XCTAssertEqual(prior.publication, .notPublished)
    XCTAssertEqual(prior.result, .refused)
    XCTAssertNil(prior.consumption)
    XCTAssertEqual(rejected.sends, 0)
    XCTAssertEqual(rejected.finishes, 1)
    let uncertain = SimulatedPaste()
    let lost = uncertain.run(publish: {
      uncertain.generation = 1
      uncertain.marker = true
      uncertain.text = "temporary"
      throw Refusal.stale
    })
    XCTAssertEqual(lost.publication, .unconfirmed)
    XCTAssertEqual(lost.result, .interrupted)
    XCTAssertEqual(lost.cleanup, .restored)
    XCTAssertEqual(uncertain.text, "old")
    XCTAssertEqual(uncertain.sends, 0)
    XCTAssertEqual(uncertain.finishes, 1)
    let expired = SimulatedPaste()
    let late = expired.run(deadline: .milliseconds(20), cleanup: { expired.elapsed = .milliseconds(20) })
    XCTAssertEqual(late.consumption, .completed)
    XCTAssertEqual(late.cleanup, .restored)
    XCTAssertEqual(late.result, .interrupted)
    let revoked = SimulatedPaste()
    let receipt = revoked.run(publish: { revoked.active = false })
    XCTAssertEqual(receipt.publication, .published)
    XCTAssertEqual(receipt.dispatch, .refused)
    XCTAssertNil(receipt.consumption)
    XCTAssertEqual(receipt.result, .interrupted)
    XCTAssertEqual(revoked.sends, 0)
    XCTAssertEqual(revoked.finishes, 1)
    XCTAssertEqual(revoked.text, "old")
    for result in [KeyGuardian.Result.refused, .isolated, .interrupted] {
      let board = SimulatedPaste()
      let settled = board.run(send: { result }, read: {
        XCTFail("No confirmed delivery")
        return true
      })
      XCTAssertEqual(settled.dispatch, result)
      XCTAssertNil(settled.consumption)
      XCTAssertEqual(settled.result, result == .isolated ? .isolated : .interrupted)
      XCTAssertEqual(board.finishes, 1)
    }
  }

  func testExecutorCrash() throws {
    if let name = ProcessInfo.processInfo.environment["AGH_TEST_EXECUTOR"] {
      guard name != NSPasteboard.Name.general.rawValue else { throw Refusal.forbidden }
      let board = NSPasteboard(name: .init(name))
      let watch = try ClipboardWatch(child: peer(board))
      try watch.begin("body") {}
      guard watch.owned(), board.string(forType: .string) == "body" else { throw Refusal.stale }
      kill(getpid(), SIGKILL)
      return
    }
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    board.setString("original", forType: .string)
    let count = board.changeCount
    let executor = peer(board)
    executor.arguments = [
      "-XCTest", "DesktopRuntimeTests.ClipboardTests/testExecutorCrash",
      Bundle(for: ClipboardTests.self).bundlePath,
    ]
    executor.environment = ["AGH_TEST_EXECUTOR": board.name.rawValue]
    try executor.run()
    executor.waitUntilExit()
    XCTAssertEqual(executor.terminationReason, .uncaughtSignal)
    XCTAssertEqual(executor.terminationStatus, SIGKILL)
    let until = ContinuousClock.now + .seconds(3)
    while .now < until && board.string(forType: .string) != "original" { usleep(5000) }
    XCTAssertEqual(board.string(forType: .string), "original")
    XCTAssertEqual(board.changeCount, count + 2)
  }

  func testPrivatePeer() throws {
    if let name = ProcessInfo.processInfo.environment["AGH_TEST_BOARD"] {
      guard name != NSPasteboard.Name.general.rawValue else { throw Refusal.forbidden }
      let link = try ClipboardWatch.receive()
      do {
        try ClipboardWatch.serve(link, current: { true }) { try Clipboard(NSPasteboard(name: .init(name))) }
      } catch Refusal.stale { return }
      return
    }
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let prefix = "草稿\ne\u{301}\n👩🏽‍💻\n结束"
    let body = prefix + String(repeating: "a", count: 4096 - prefix.utf8.count)
    for mode in ["deny", "revoke", "supersede", "disconnect", "timeout", "restore"] {
      board.clearContents()
      board.setString("prior", forType: .string)
      let initial = board.changeCount
      let child = peer(board)
      var watch: ClipboardWatch? = try ClipboardWatch(child: child)
      if mode == "deny" {
        XCTAssertThrowsError(try watch?.begin(body) { throw Refusal.forbidden })
        XCTAssertThrowsError(try watch?.begin(body) { XCTFail("reused denial") })
        XCTAssertEqual(watch?.finish(), .restored)
        XCTAssertEqual(board.changeCount, initial)
      } else if mode == "revoke" {
        var checks = 0
        XCTAssertThrowsError(
          try watch?.begin("body") {
            checks += 1
            if checks == 2 { throw Refusal.forbidden }
          })
        XCTAssertEqual(checks, 2)
        XCTAssertThrowsError(try watch?.begin("body") { XCTFail("retried revoked request") })
        XCTAssertEqual(watch?.finish(), .restored)
        XCTAssertEqual(board.changeCount, initial)
      } else {
        if mode == "restore" { XCTAssertEqual(watch?.owned(), false) }
        XCTAssertNoThrow(try watch?.begin(body) {})
        XCTAssertThrowsError(try watch?.begin(body) { XCTFail("reused approval") })
        XCTAssertEqual(board.data(forType: .string), Data(body.utf8))
        XCTAssertNil(board.data(forType: .html))
        XCTAssertEqual(watch?.owned(), true)
        if mode == "supersede" {
          board.clearContents()
          board.setString("user", forType: .string)
          XCTAssertEqual(watch?.owned(), false)
          XCTAssertEqual(watch?.finish(), .superseded)
        } else if mode == "disconnect" {
          watch = nil
        } else {
          if mode == "timeout" { child.waitUntilExit() }
          XCTAssertEqual(watch?.finish(), .restored)
        }
      }
      child.waitUntilExit()
      XCTAssertEqual(child.terminationStatus, 0)
      XCTAssertEqual(board.string(forType: .string), mode == "supersede" ? "user" : "prior")
      XCTAssertEqual(board.changeCount, initial + (["deny", "revoke"].contains(mode) ? 0 : 2))
    }
  }
}
