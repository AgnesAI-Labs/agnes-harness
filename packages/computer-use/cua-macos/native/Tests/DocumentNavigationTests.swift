import AppKit
import Carbon
import XCTest

@testable import CUAFeatures

final class DocumentNavigationTests: XCTestCase {
  private func shortcut(_ end: Bool, shift: Bool) throws -> Shortcut {
    return try Shortcut(params: ["appHandle": "a", "key": end ? "ArrowDown" : "ArrowUp",
      "modifiers": shift ? ["shift", "command"] : ["command"]])
  }

  @MainActor
  func testMoveOrExtendToDocumentBoundariesWithoutChangingText() throws {
    let editor = NSTextView()
    let other = NSTextView()
    let body = "A\u{301}🧑🏽‍💻\n中文\n🇨🇳"
    let caret = "A\u{301}🧑🏽‍💻\n".utf16.count
    editor.string = body
    other.string = body
    other.setSelectedRange(NSRange(location: 0, length: 2))
    for end in [false, true] {
      for shift in [false, true] {
        let key = try shortcut(end, shift: shift)
        XCTAssertEqual(key.mechanism, "AXSelectedTextRange")
        editor.setSelectedRange(NSRange(location: caret, length: 0))
        let target = try key.selection(editor.string, caret: editor.selectedRange().location)
        editor.setSelectedRange(target)
        let expected =
          shift
          ? NSRange(location: end ? caret : 0, length: end ? body.utf16.count - caret : caret)
          : NSRange(location: end ? body.utf16.count : 0, length: 0)
        XCTAssertEqual(editor.selectedRange(), expected)
        XCTAssertTrue(TextWrite.matches(editor.string, body))
        XCTAssertEqual(other.selectedRange(), NSRange(location: 0, length: 2))
        XCTAssertTrue(TextWrite.matches(other.string, body))
        for bad in [-1, 1, 3, end ? body.utf16.count : 0, body.utf16.count + 1] {
          XCTAssertThrowsError(try key.selection(body, caret: bad))
        }
      }
    }
  }

  func testOnlyOneLocalEditorAndNoAmbiguousControl() {
    let roles = [kAXWindowRole, kAXScrollAreaRole, kAXTextAreaRole]
    let document = Array("file:///isolated/example.txt".utf16)
    XCTAssertTrue(DocumentNavigation.accepts(document, roles: roles))
    XCTAssertFalse(DocumentNavigation.accepts(nil, roles: roles))
    for value in [
      "", "https://example.invalid/file", "file://remote/file", "file:relative",
      "file:////share/file", "file:///", "file:///dir/", "file:///doc?q", "file:///../doc",
    ] {
      XCTAssertFalse(DocumentNavigation.accepts(Array(value.utf16), roles: roles), value)
    }
    for role in [kAXTextAreaRole, kAXTextFieldRole, kAXButtonRole, kAXSheetRole, "AXWebArea"] {
      XCTAssertFalse(DocumentNavigation.accepts(document, roles: roles + [role]))
    }
    for label in ["Password", "API key", "验证码"] {
      XCTAssertTrue(KeyboardPlan.sensitive(label))
    }
  }

  func testRejectsIMEAndLayoutDrift() throws {
    XCTAssertTrue(KeyboardLayout.acceptsSource(kTISTypeKeyboardLayout as String))
    XCTAssertFalse(KeyboardLayout.acceptsSource(kTISTypeKeyboardInputMode as String))
    XCTAssertFalse(KeyboardLayout.acceptsSource(kTISTypeKeyboardInputMethodModeEnabled as String))
    let layout = KeyboardLayout(id: "one", data: Data([1]), keyboard: 40)
    try layout.requireSame(layout)
    XCTAssertThrowsError(try layout.requireSame(nil))
    XCTAssertThrowsError(try layout.requireSame(.init(id: "two", data: layout.data, keyboard: 40)))
    XCTAssertThrowsError(try layout.requireSame(.init(id: "one", data: Data([2]), keyboard: 40)))
    XCTAssertThrowsError(try layout.requireSame(.init(id: "one", data: layout.data, keyboard: 41)))
  }

  func testDispatchBoundaryAndUnknownResultQuarantine() throws {
    for fault in ["ok", "stale", "revoke", "stop", "activity", "disconnect", "lost", "mismatch"] {
      var activity = 0
      let fence = SessionFence(activity: { activity })
      let owner = KeyGuardian.Owner(lease: "lease", action: "nav", epoch: 1)
      try fence.open("lease", 1)
      var writes = 0
      var reads = 0
      let result = try fence.dispatch("lease", epoch: 1, action: "nav", activity: 0) {
        DocumentNavigation.apply(fence: fence, owner: owner, activity: 0) { commit in
          if fault == "stale" { throw Refusal.stale }
          if fault == "revoke" { _ = try fence.stop("lease", epoch: nil) }
          if fault == "stop" { _ = try fence.stop("lease", epoch: 2) }
          if fault == "activity" { activity += 1 }
          try commit()
          writes += 1
          if fault == "disconnect" { fence.invalidate() }
          if fault == "lost" { throw Refusal.unconfirmed }
        } verify: {
          reads += 1
          if fault == "mismatch" { throw Refusal.unconfirmed }
        }
      }
      let refused = ["stale", "revoke", "stop", "activity"].contains(fault)
      XCTAssertEqual(writes, refused ? 0 : 1, fault)
      XCTAssertEqual(reads, ["ok", "mismatch"].contains(fault) ? 1 : 0, fault)
      XCTAssertEqual(result, refused ? .refused : fault == "ok" ? .completed : .interrupted, fault)
      if result == .interrupted {
        XCTAssertThrowsError(try fence.requireControl())
        XCTAssertThrowsError(
          try fence.dispatch("lease", epoch: 1, action: "next", activity: activity) {
            XCTFail("late dispatch")
          })
      }
    }
  }
}
