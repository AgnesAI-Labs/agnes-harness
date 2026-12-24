import AppKit
import XCTest
@testable import CUAFeatures

// Only isolated named boards, synthetic contents, and no keyboard dispatch.
final class ParentClipboardTests: XCTestCase {
  func testSameGenerationReplacementDuringRevalidation() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("first", forType: .string))
    let snapshot = try Clipboard(board)
    let start = board.changeCount
    var entered = false
    XCTAssertThrowsError(try snapshot.publish("temporary") {
      entered = true
      XCTAssertTrue(board.setString("second", forType: .string))
      XCTAssertEqual(board.string(forType: .string), "second")
      XCTAssertEqual(board.changeCount, start)
    })
    XCTAssertTrue(entered)
    XCTAssertEqual(board.string(forType: .string), "second")
    _ = snapshot.finish()
    XCTAssertEqual(board.string(forType: .string), "second")
    XCTAssertEqual(board.changeCount, start)
  }

  func testGenerationChangeDuringRevalidation() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("first", forType: .string))
    let snapshot = try Clipboard(board)
    XCTAssertThrowsError(try snapshot.publish("temporary") {
      board.clearContents()
      XCTAssertTrue(board.setString("second", forType: .string))
    })
    _ = snapshot.finish()
    XCTAssertEqual(board.string(forType: .string), "second")
  }

  func testSameGenerationReplacementAfterPublication() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("first", forType: .string))
    let snapshot = try Clipboard(board)
    try snapshot.publish("temporary")
    let start = board.changeCount
    XCTAssertTrue(board.setString("second", forType: .string))
    XCTAssertEqual(board.string(forType: .string), "second")
    XCTAssertEqual(board.changeCount, start)
    XCTAssertFalse(snapshot.owns)
    _ = snapshot.finish()
    XCTAssertEqual(board.string(forType: .string), "second")
    XCTAssertEqual(board.changeCount, start)
  }

  func testSeparateWatcherRechecksAfterBackup() throws {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    XCTAssertTrue(board.setString("first", forType: .string))
    let child = KeyWatchTests.peer()
    child.arguments = [
      "-XCTest", "DesktopRuntimeTests.ClipboardTests/testPrivatePeer",
      Bundle(for: ClipboardTests.self).bundlePath,
    ]
    child.environment = ["AGH_TEST_BOARD": board.name.rawValue]
    let watch = try ClipboardWatch(child: child)
    let start = board.changeCount
    var checks = 0
    XCTAssertThrowsError(try watch.begin("temporary") {
      checks += 1
      if checks == 2 {
        XCTAssertTrue(board.setString("second", forType: .string))
        XCTAssertEqual(board.string(forType: .string), "second")
        XCTAssertEqual(board.changeCount, start)
      }
    })
    XCTAssertEqual(checks, 2)
    _ = watch.finish()
    child.waitUntilExit()
    XCTAssertEqual(board.string(forType: .string), "second")
    XCTAssertEqual(board.changeCount, start)
  }
}
