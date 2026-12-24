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
    var reads = 0
    var allowed = true
    XCTAssertEqual(
      PasteConsumption.wait(deadline: .now, live: { allowed }) {
        reads += 1
        return true
      }, .interrupted)
    XCTAssertEqual(reads, 0)
    XCTAssertEqual(
      PasteConsumption.wait(deadline: .now + .seconds(1), live: { allowed }) {
        reads += 1
        allowed = false
        return true
      }, .interrupted)
    XCTAssertEqual(reads, 1)
    XCTAssertEqual(
      PasteConsumption.wait(deadline: .now + .seconds(1), live: { true }) {
        throw Refusal.stale
      }, .interrupted)
    XCTAssertEqual(
      PasteConsumption.wait(deadline: .now + .seconds(1), live: { true }) {
        reads += 1
        return reads == 3
      }, .completed)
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
