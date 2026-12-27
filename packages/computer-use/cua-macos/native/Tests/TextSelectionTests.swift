import Foundation
import XCTest

@testable import CUAFeatures

final class TextSelectionTests: XCTestCase {
  func testLiteralSelectionUsesAdjacentContextAndTheSameUTF16BoundsAsTheSetter() throws {
    let target = "e\u{301}\r\n👩🏽‍💻"
    let value = "😀" + target + "!中" + target + "?"
    let params: Object = ["text": target, "prefix": "中", "suffix": "?"]
    let selection = try TextWrite.selection(params, in: value)
    XCTAssertEqual(selection, NSRange(location: 15, length: 11))
    for (mode, offset) in [("cursor_before", 15), ("cursor_after", 26)] {
      let query = params.merging(["selectionType": mode]) { $1 }
      XCTAssertEqual(try TextWrite.selection(query, in: value), NSRange(location: offset, length: 0))
    }
    for patch: Object in [["text": "é\r\n👩🏽‍💻"], ["text": "E\u{301}\r\n👩🏽‍💻"],
      ["prefix": "!"], ["suffix": "!"], ["prefix": "😀"]] {
      XCTAssertThrowsError(try TextWrite.selection(params.merging(patch) { $1 }, in: value)) {
        XCTAssertEqual($0 as? TextMatchFailure, .notFound)
      }
    }
    XCTAssertThrowsError(try TextWrite.selection(["text": "😀😀"], in: "😀😀😀")) {
      XCTAssertEqual($0 as? TextMatchFailure, .ambiguous)
    }
    XCTAssertEqual(try TextWrite.selection(["text": "😀😀", "prefix": "😀"], in: "😀😀😀"),
      NSRange(location: 2, length: 4))

    let action = "AXTextArea.AXSelectedTextRange.Set"
    let catalog = try AXActionCatalog(role: "AXTextArea", actions: [],
      attributes: ["AXSelectedTextRange"], text: value, writable: { _ in true })
    func resolve(_ start: Int, _ length: Int) throws {
      _ = try catalog.resolve(action, argument: ["location": start, "length": length])
    }
    XCTAssertNoThrow(try resolve(selection.location, selection.length))
    XCTAssertNoThrow(try resolve(26, 0))
    for offset in [1, 16, 18, 20, 21, 22, 23, 24, 25] {
      XCTAssertThrowsError(try resolve(offset, 0))
      XCTAssertThrowsError(try resolve(0, offset))
    }
    XCTAssertThrowsError(try resolve(27, 1))
  }

  func testInvalidSelectionsAndNonSelectionCommandsKeepTheirOriginalRefusals() {
    let oversized = String(repeating: "a", count: 65537)
    let rejected: [(Object, String, Refusal)] = [
      (["text": ""], "abc", .forbidden),
      (["text": "x", "selectionType": "other"], "abc", .forbidden),
      (["text": "x"], oversized, .ambiguous),
      (["text": oversized], "abc", .ambiguous),
      (["text": "👩"], "👩🏽‍💻", .ambiguous),
      (["text": "e"], "e\u{301}e\u{301}", .ambiguous),
      (["text": "e", "suffix": "\u{301}"], "e\u{301}", .stale),
      (["text": "e", "suffix": "\u{301}"], "e\u{301}e\u{301}", .ambiguous),
    ]
    for (params, value, cause) in rejected {
      XCTAssertThrowsError(try TextWrite.selection(params, in: value)) {
        XCTAssertEqual($0 as? Refusal, cause)
      }
    }
    XCTAssertThrowsError(try selectionRange("aa", in: "aaa", selection: .text)) {
      XCTAssertEqual($0 as? Refusal, .ambiguous)
    }
  }

  func testSelectionConfirmsOnlyTheSameDocumentLiteralAndBothEndpoints() throws {
    let value = "😀e\u{301}!"
    let target = try TextWrite.selection(["text": "e\u{301}"], in: value)
    let document = Array("doc-é".utf16)
    let prior = NSRange(location: 0, length: 0)
    var writes = [NSRange]()
    func select(_ range: NSRange, initial: String = value, after: TextWrite.SelectionState?) throws {
      writes = []
      try TextWrite.select(expected: value, range: range, read: {
        if writes.isEmpty { return (initial, document, prior) }
        guard let after else { throw Refusal.stale }
        return after
      }, write: { writes.append(NSRange(location: $0.location, length: $0.length)) })
    }
    for requested in [target, NSRange(location: 2, length: 0), NSRange(location: 4, length: 0)] {
      try select(requested, after: (value, document, requested))
      XCTAssertEqual(writes, [requested])
    }
    for invalid in [NSRange(location: 1, length: 0), NSRange(location: 2, length: 1),
      NSRange(location: 4, length: Int.max)] {
      XCTAssertThrowsError(try select(invalid, after: nil))
      XCTAssertTrue(writes.isEmpty)
    }
    XCTAssertThrowsError(try select(target, initial: "😀é!", after: nil))
    XCTAssertTrue(writes.isEmpty)
    let changes: [TextWrite.SelectionState?] = [
      (value, Array("doc-e\u{301}".utf16), target), (value, nil, target),
      ("😀é!", document, target), (value, document, NSRange(location: 2, length: 0)),
      (value, document, NSRange(location: 0, length: 4)), nil,
    ]
    for changed in changes {
      XCTAssertThrowsError(try select(target, after: changed)) { XCTAssertEqual($0 as? Refusal, .unconfirmed) }
      XCTAssertEqual(writes, [target])
    }
  }

  func testUnicodeRejectsAnUnsafeIntermediateCaretBeforeSendingAnyPrefix() throws {
    // At the second event boundary the leading Hangul jamo joins the editor's
    // trailing vowel. The final ASCII separator hides this in a whole-edit check.
    let original = UnicodeInsertion.State(value: "\u{1161}", caret: 0)
    let content = String(repeating: "a", count: 39) + "\u{1100}!"
    XCTAssertNoThrow(try original.inserting(content))
    var sent = [UInt16]()
    let result = UnicodeInsertion.apply(content, to: original, send: { _, units in
      sent += units
      return .completed
    }, verify: { _ in true })
    XCTAssertEqual(result, .refused)
    XCTAssertTrue(sent.isEmpty)
  }

  func testUnicodePreservesMixedTextAndStopsWhenPrefixIsUnconfirmed() throws {
    let original = UnicodeInsertion.State(value: "左😀右", caret: 3)
    let content = String(repeating: "中", count: 19) + "👩🏽‍💻\ne\u{301}End"
    var sent = [UInt16]()
    func apply(confirmed: Bool) -> KeyGuardian.Result {
      sent = []
      return UnicodeInsertion.apply(content, to: original, send: { prior, units in
        XCTAssertEqual(prior.caret, 3 + sent.count)
        XCTAssertLessThanOrEqual(units.count, 20)
        sent += units
        return .completed
      }, verify: { state in
        XCTAssertEqual(state.caret, 3 + sent.count)
        XCTAssertEqual(Array(state.value.utf16), Array("左😀".utf16) + sent + Array("右".utf16))
        return confirmed
      })
    }
    XCTAssertEqual(apply(confirmed: true), .completed)
    XCTAssertEqual(sent, Array(content.utf16))
    XCTAssertEqual(apply(confirmed: false), .interrupted)
    XCTAssertEqual(sent, Array(content.utf16.prefix(19)))
  }
}
