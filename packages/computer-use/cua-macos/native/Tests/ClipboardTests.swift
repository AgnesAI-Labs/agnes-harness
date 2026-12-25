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

  func testBackupPreservesEveryRepresentationWithinOneBudget() throws {
    let formats: [[NSPasteboard.PasteboardType]] = [[.string, .rtf], [.string]]
    let advertised: [NSPasteboard.PasteboardType] = [.rtf, .string]
    let alias = NSPasteboard.PasteboardType("NSStringPboardType")
    let text = try Clipboard.snapshot([[.string]], advertised: [.string, alias]) { _, type in
      XCTAssertEqual(type, .string)
      return Data([1])
    }
    XCTAssertEqual(text.first?.map(\.type), [.string])
    for extra in [alias, .init("org.example.extra")] {
      XCTAssertThrowsError(try Clipboard.snapshot([[.rtf]], advertised: [.rtf, extra]) { _, _ in
        XCTFail("Unbacked board representation")
        return nil
      })
    }
    let large = Data(repeating: 7, count: 32 * 1024 * 1024 - 2)
    let backup = try Clipboard.snapshot(formats, advertised: advertised) { index, type in
      type == .rtf ? large : Data([UInt8(index)])
    }
    XCTAssertEqual(backup.map { $0.map(\.type) }, formats)
    XCTAssertEqual(backup.map { $0.map(\.bytes) }, [[Data([0]), large], [Data([1])]])
    XCTAssertThrowsError(try Clipboard.snapshot(formats, advertised: advertised) { _, type in
      type == .rtf ? large : Data([1, 2])
    })
    XCTAssertThrowsError(try Clipboard.snapshot(formats, advertised: advertised) { _, _ in nil })
    for invalid in [formats + [[Clipboard.owner]], [[.string]], [[.string, .rtf, .rtf]],
      [[.string], [.init("org.nspasteboard.ConcealedType")]], [[.string], [.fileURL, .init("filePromise")]]] {
      XCTAssertThrowsError(try Clipboard.snapshot(invalid, advertised: advertised) { _, _ in
        XCTFail("Unsafe or incomplete format inventory")
        return nil
      })
    }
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
      board.setData(Data(repeating: 1, count: type == .rtf ? 32 * 1024 * 1024 + 1 : 8), forType: type)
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
    static let plain = try! PastePlan(.init(text: "temporary"),
      replacing: ("", [1], NSRange(location: 0, length: 0)), purpose: .insert)
    private var published = [Clipboard.Flavor]()
    var html: Data?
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
    private var loss: Clipboard.Cleanup? {
      guard generation == 1 else { return generation == 0 ? .restored : .superseded }
      let types: [NSPasteboard.PasteboardType] = html == nil
        ? [Clipboard.owner, .string] : [Clipboard.owner, .html, .string]
      return Clipboard.ownershipLoss(published, types: types) { type in
        if type == Clipboard.owner { return marker ? Data([1]) : nil }
        return type == .html ? html : Data(text.utf8)
      }
    }
    var owns: Bool {
      let acknowledgement = loss == nil
      checkingOwnership()
      return acknowledgement
    }

    func publish(_ content: String, valid: () -> Bool, beforeClear: () throws -> Void) throws {
      try beforeClear()
      guard valid() else { throw Refusal.stale }
      published = try Clipboard.Payload(text: content).item(marker: Data([1]))
      generation = 1
      marker = true
      text = content
    }

    func finish(exclusive: () -> Bool = { true }) -> Clipboard.Cleanup {
      finishes += 1
      guard exclusive() else { return .failed }
      if let loss { return loss }
      text = "old"
      html = nil
      marker = false
      return .restored
    }

    func run(plan: PastePlan = SimulatedPaste.plain, deadline: Duration = .seconds(4),
      validate: () throws -> Void = {}, backup: () throws -> Void = {},
      publish: () throws -> Void = {}, afterPublish: () -> Void = {},
      send: () throws -> KeyGuardian.Result = { .completed }, read: () throws -> Bool = { true },
      editor: () throws -> PastePlan.Readback? = {
        .init(state: ("temporary", [1], NSRange(location: 9, length: 0)), format: .text)
      },
      cleanup: () -> Void = {}, failed: Bool = false
    ) -> PastePlan.Receipt {
      let start = ContinuousClock.now
      let clock = PasteConsumption.Clock(now: { start + self.elapsed }, pause: { self.elapsed += $0 })
      return plan.run(deadline: start + deadline, clock: clock, live: { active }, validate: validate,
        publish: { payload, check, willPublish in
          try check()
          try backup()
          try check()
          willPublish()
          published = payload.item(marker: Data([1]))
          try publish()
          generation = 1
          marker = true
          html = published.first { $0.type == .html }?.bytes
          text = String(decoding: published.first { $0.type == .string }?.bytes ?? Data(), as: UTF8.self)
          afterPublish()
        }, owned: { owns }, send: { _ in
          sends += 1
          return try send()
        }, read: { _ in try read() ? editor() : nil }, finish: {
          cleanup()
          if failed { finishes += 1; return .failed }
          return finish()
        }, takeover: { stopped = true }, isolate: { isolated = true })
    }
  }

  func testWatcherKeepsCleanupExclusiveAcrossRevocationAndDisconnect() throws {
    enum Exit: CaseIterable {
      case busy, denied, disconnected, revoked, lostLock, userCopy, permissionDuringCheck, lostDuringCleanup
    }
    for exit in Exit.allCases {
      let board = SimulatedPaste()
      var exclusive = exit != .busy
      var permitted = exit != .denied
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
          case .busy, .denied: XCTFail("Unavailable watcher reached publication")
          case .disconnected, .lostDuringCleanup: return Data()
          case .revoked: board.active = false
          case .lostLock: exclusive = false
          case .userCopy: board.generation += 1; board.text = "new"
          case .permissionDuringCheck: break
          }
          return Data([3])
        }, pump: {}, current: { board.active }, exclusive: {
          exclusive && !(exit == .lostDuringCleanup && board.finishes > 0)
        }, recheck: { permitted }) {
          snapshots += 1
          return board
        }
      } catch Refusal.stale where exit == .denied {}
      if exit == .busy || exit == .denied {
        XCTAssertEqual(replies, exit == .busy ? [] : [1, Clipboard.Cleanup.restored.rawValue])
        XCTAssertEqual(snapshots, 0)
        continue
      }
      let lost = exit == .lostLock || exit == .lostDuringCleanup
      let expected: Clipboard.Cleanup = lost ? .failed : (exit == .userCopy ? .superseded : .restored)
      XCTAssertEqual(replies, [1, 2, 3, expected.rawValue], "\(exit)")
      XCTAssertEqual(board.finishes, exit == .lostLock ? 0 : 1, "\(exit)")
      XCTAssertEqual(board.text, lost ? "temporary" : (exit == .userCopy ? "new" : "old"), "\(exit)")
    }
  }

  func testMenuPasteKeepsTheOriginalCommandAndStopsOnFocusOrPointerChanges() throws {
    let context = PasteMenuState(pid: 42, launched: 12, point: CGPoint(x: 4, y: 6))
    for outcome in ["ok", "menu", "focus", "pointer", "restart", "busy", "unknown", "ignored", "copy", "switch"] {
      let board = SimulatedPaste()
      var presses = [Int]()
      var current = context
      let result = board.run(validate: {
        if board.generation == 1 && outcome == "menu" { throw Refusal.stale }
      }, send: {
        context.perform(7, current: {
          // A fresh user copy can arrive while sampling the frontmost app and pointer.
          if outcome == "copy", board.generation == 1 {
            board.generation += 1
            board.text = "user copy"
          }
          return current
        }, ready: { outcome != "busy" && board.owns }, owned: {
          if outcome == "switch" { current = .init(pid: 43, launched: 12, point: context.point) }
          return board.owns
        }, press: {
          presses.append($0)
          if outcome == "focus" { current = .init(pid: 43, launched: 12, point: context.point) }
          if outcome == "restart" { current = .init(pid: 42, launched: 13, point: context.point) }
          if outcome == "pointer" { current = .init(pid: 42, launched: 12, point: .zero) }
          return outcome == "unknown" ? .cannotComplete : .success
        })
      }, read: { outcome != "ignored" })
      XCTAssertEqual(result.result, outcome == "ok" ? .completed : .interrupted, outcome)
      XCTAssertEqual(presses, ["menu", "busy", "copy", "switch"].contains(outcome) ? [] : [7], outcome)
      XCTAssertEqual(result.cleanup, outcome == "copy" ? .superseded : .restored)
      XCTAssertEqual(board.text, outcome == "copy" ? "user copy" : "old")
      XCTAssertEqual(board.stopped, outcome == "copy")
      XCTAssertEqual(board.finishes, 1)
    }
  }

  func testStaticHTMLRequiresExactApprovedTextAndFormatEvidence() throws {
    let original: TextWrite.SelectionState = ("a旧😀", [1], NSRange(location: 1, length: 1))
    let text = "中 & e\u{301}👩🏽‍💻"
    let html = "<strong>中 &amp; e\u{301}👩🏽‍💻</strong>"
    let content = try Clipboard.Payload(html: html, approvedText: text)
    XCTAssertThrowsError(try PastePlan(content, replacing: original, purpose: .replaceSelection))
    XCTAssertThrowsError(try PastePlan(content, replacing: original, purpose: .insert, verifiesHTML: true))
    XCTAssertThrowsError(try PastePlan(content, replacing: (original.value, nil, original.selection),
      purpose: .replaceSelection, verifiesHTML: true))
    for unsafe in [
      "<img src='https://example.invalid'>", "<b onclick='x'>body</b>", "<script>x</script>",
      "<b><i>body</i></b>", "<b>body</i>", "<b>other</b>", "<b>body</b>\0",
    ] {
      XCTAssertThrowsError(try Clipboard.Payload(html: unsafe, approvedText: "body"))
    }
    XCTAssertThrowsError(try Clipboard.Payload(html: "<b>é</b>", approvedText: "e\u{301}"))
    for body in [" x", "x ", "x  y", "x \ny", "\u{fffc}"] {
      let source = body.replacingOccurrences(of: "\n", with: "<br>")
      XCTAssertThrowsError(try Clipboard.Payload(html: "<b>\(source)</b>", approvedText: body))
    }
    let escaped = try Clipboard.Payload(html: "<em>&lt;中&gt;<br>文</em>", approvedText: "<中>\n文")
    let insert = try PastePlan(escaped, replacing: ("", [1], NSRange(location: 0, length: 0)),
      purpose: .insert, verifiesHTML: true)
    let inserted = SimulatedPaste().run(plan: insert, editor: {
      .init(state: ("<中>\n文", [1], NSRange(location: 5, length: 0)),
        format: .styled(.italic, NSRange(location: 0, length: 5)))
    })
    XCTAssertEqual(inserted.result, .completed)
    for count in [4089, 4090] {
      let body = String(repeating: "a", count: count)
      let source = "<b>\(body)</b>"
      if count == 4089 {
        XCTAssertNoThrow(try Clipboard.Payload(html: source, approvedText: body))
      } else {
        XCTAssertThrowsError(try Clipboard.Payload(html: source, approvedText: body))
      }
    }

    let plan = try PastePlan(content, replacing: original, purpose: .replaceSelection, verifiesHTML: true)
    let range = NSRange(location: 1, length: text.utf16.count)
    let caret = NSRange(location: NSMaxRange(range), length: 0)
    for outcome in ["ok", "plain", "wrongStyle", "wrongRange", "document", "caret", "partial",
      "neighbor", "user", "timeout", "revoked"] {
      let board = SimulatedPaste()
      let receipt = board.run(plan: plan, send: {
        XCTAssertEqual(board.html, Data(html.utf8))
        XCTAssertTrue(TextWrite.matches(board.text, text))
        return .completed
      }, editor: {
        if outcome == "timeout" || board.elapsed < .milliseconds(30) {
          return .init(state: original, format: .text)
        }
        if outcome == "revoked" { board.active = false }
        if outcome == "user" { board.html = Data("<i>new</i>".utf8) }
        let value = outcome == "partial" ? "a中😀" : (outcome == "neighbor" ? "b" : "a") + text + "😀"
        let format: PastePlan.Format = outcome == "plain" ? .text :
          .styled(outcome == "wrongStyle" ? .italic : .bold, outcome == "wrongRange" ? caret : range)
        return .init(state: (value, outcome == "document" ? [2] : [1],
          outcome == "caret" ? range : caret), format: format)
      })
      XCTAssertEqual(receipt.result, outcome == "ok" ? .completed : .interrupted, outcome)
      XCTAssertEqual(receipt.cleanup, outcome == "user" ? .superseded : .restored, outcome)
      XCTAssertEqual(board.html, outcome == "user" ? Data("<i>new</i>".utf8) : nil, outcome)
      if outcome == "timeout" { XCTAssertEqual(board.elapsed, .seconds(1)) }
      XCTAssertEqual(board.sends, 1)
      XCTAssertEqual(board.finishes, 1)
    }
  }

  func testPasteWaitsForTheOriginalEditorAndFinalizesOnce() throws {
    let original: TextWrite.SelectionState = ("a😀", [1], NSRange(location: 1, length: 0))
    let body = "中\ne\u{301}👩🏽‍💻"
    let plan = try PastePlan(inserting: body, into: original, edit: "typeText", created: false)
    let empty: TextWrite.SelectionState = ("", nil, NSRange(location: 0, length: 0))
    XCTAssertNoThrow(try PastePlan(inserting: body, into: empty, edit: "setValue", created: true))
    XCTAssertThrowsError(try PastePlan(inserting: body, into: empty, edit: "setValue", created: false))
    XCTAssertThrowsError(try PastePlan(inserting: body, into: original, edit: nil, created: false))
    XCTAssertThrowsError(try PastePlan(inserting: body, into: original, edit: "setValue", created: false))
    XCTAssertThrowsError(try PastePlan(inserting: body, into: ("a", [1], NSRange(location: 0, length: 1)),
      edit: "typeText", created: false))
    for value in ["a" + body + "😀", "a中\né👩🏽‍💻😀", "a中\ne\u{301}👩🏽‍💻"] {
      let board = SimulatedPaste()
      let receipt = board.run(plan: plan, send: {
        XCTAssertNil(board.html)
        XCTAssertTrue(TextWrite.matches(board.text, body))
        return .completed
      }, editor: {
        .init(state: (value, [1], NSRange(location: 1 + body.utf16.count, length: 0)), format: .text)
      })
      XCTAssertEqual(receipt.result, TextWrite.matches(value, "a" + body + "😀") ? .completed : .interrupted)
      XCTAssertEqual(board.sends, 1)
      XCTAssertEqual(board.text, "old")
    }
    XCTAssertThrowsError(try PastePlan(.init(text: body),
      replacing: ("a😀", [1], NSRange(location: 2, length: 0)), purpose: .insert))
    XCTAssertThrowsError(try PastePlan(.init(text: body), replacing: original, purpose: .replaceSelection))
    for invalid in ["\t", "\r", "\r\n", String(repeating: "a", count: 4097)] {
      XCTAssertThrowsError(try Clipboard.Payload(text: invalid))
    }
    XCTAssertNoThrow(try Clipboard.Payload(text: String(repeating: "😀", count: 1024)))

    for changed in ["document", "selection", "partial"] {
      let moved = SimulatedPaste()
      let outcome = moved.run(plan: plan, editor: {
        let value = changed == "partial" ? "a中😀" : "a" + body + "😀"
        let caret = NSRange(location: changed == "selection" ? 1 : 1 + body.utf16.count, length: 0)
        return .init(state: (value, changed == "document" ? [2] : [1], caret), format: .text)
      })
      XCTAssertEqual(outcome.result, .interrupted, changed)
      XCTAssertEqual(outcome.cleanup, .restored)
      XCTAssertEqual(moved.sends, 1)
      XCTAssertEqual(moved.elapsed, .zero)
    }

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
    // A blocking AXPress can return after the consumption deadline.
    // Its acknowledgement must not buy another second of polling.
    for cost in [Duration.milliseconds(950), .seconds(1)] {
      let blocked = SimulatedPaste()
      let outcome = blocked.run(send: {
        blocked.elapsed += cost
        return .completed
      }, read: {
        return blocked.elapsed >= .seconds(1)
      })
      XCTAssertEqual(blocked.elapsed, .seconds(1))
      XCTAssertEqual(outcome.dispatch, .completed)
      XCTAssertEqual(outcome.consumption, .interrupted)
      XCTAssertEqual(outcome.cleanup, .restored)
      XCTAssertEqual(blocked.sends, 1)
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
      // A missing marker at the same generation leaves ownership unknown.
      XCTAssertEqual(receipt.cleanup, duringRead ? .superseded : .failed)
      XCTAssertEqual(receipt.result, duringRead ? .interrupted : .isolated)
      XCTAssertEqual(board.stopped, duringRead)
      XCTAssertEqual(board.isolated, !duringRead)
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
    let prior = rejected.run(backup: { throw Refusal.forbidden })
    XCTAssertEqual(prior.publication, .notPublished)
    XCTAssertEqual(prior.result, .refused)
    XCTAssertNil(prior.consumption)
    XCTAssertEqual(rejected.sends, 0)
    XCTAssertEqual(rejected.finishes, 1)
    let unreadable = SimulatedPaste()
    let missed = unreadable.run(backup: { throw Refusal.unavailable })
    XCTAssertEqual(missed.publication, .notPublished)
    XCTAssertEqual(missed.result, .refused)
    XCTAssertEqual(unreadable.generation, 0)
    XCTAssertEqual(unreadable.sends, 0)
    for error in [Refusal.stale, .forbidden] {
      let uncertain = SimulatedPaste()
      let lost = uncertain.run(publish: {
        uncertain.generation = 1
        uncertain.marker = true
        uncertain.text = "temporary"
        throw error
      })
      XCTAssertEqual(lost.publication, .unconfirmed)
      XCTAssertEqual(lost.result, .interrupted)
      XCTAssertEqual(lost.cleanup, .restored)
      XCTAssertEqual(uncertain.text, "old")
      XCTAssertEqual(uncertain.sends, 0)
      XCTAssertEqual(uncertain.finishes, 1)
    }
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
