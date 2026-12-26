import CryptoKit
import XCTest

@testable import CUAFeatures

final class StatePageDeliveryTests: XCTestCase {
  private func newPages() throws -> StatePages {
    StatePages(lease: "lease", app: "app", window: "window", snapshot: "obs", windows: [],
      options: try StateOptions([:]), order: [2, 0, 1, 3, 4], limits: [], unreadable: false)
  }

  private func read(_ pages: StatePages, _ cursor: String?, _ budget: Int, suffix: String = "") throws -> Object {
    let wire = try AuthenticatedLane.resultByteLimit(requestID: "read", sequence: 1)
    return try StatePages.$textByteLimit.withValue(budget) {
      try pages.read(cursor: cursor, byteLimit: wire, check: {}) { index in
        ["elementId": "row-\(index)", "depth": 1, "role": "AXButton", "enabled": true,
          "label": "编辑 Editor 🪶\n\"" + String(repeating: "\\", count: 22) + "\"/end" + suffix]
      }
    }
  }

  func testSensitiveModelLabelsAreRedactedWithoutHidingAddressableRows() {
    XCTAssertEqual(Observation.stateLabel("Sign in"), "Sign in")
    XCTAssertEqual(Observation.stateLabel("登录 Chrome？"), "登录 Chrome？")
    XCTAssertEqual(Observation.stateLabel("Password"), "")
    XCTAssertEqual(Observation.stateLabel("地址和搜索栏"), "地址和搜索栏")
  }

  func testExactTextBudgetAndOneByteOverflowBeforeGrantingReferences() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../computer-use/test/fixtures/state-page.json")
    let vector = try Wire.object(Data(contentsOf: url))
    let pages = try newPages()
    let first = try read(pages, nil, 712)
    var normalized = first
    XCTAssertEqual(try first.string("nextCursor").utf8.count, try vector.string("nextCursor").utf8.count)
    normalized["nextCursor"] = vector["nextCursor"]
    XCTAssertEqual(normalized as NSDictionary, vector as NSDictionary)
    XCTAssertTrue(pages.delivered(2))
    XCTAssertFalse(pages.delivered(0))

    // The first record fits in raw JSON but the text block exceeds its allowance by one.
    let small = try newPages()
    let summary = try read(small, nil, 711)
    let row = try Wire.object(Data(summary.string("tree").utf8))
    XCTAssertEqual(row["summarized"] as? Bool, true)
    XCTAssertEqual(try row.string("elementId"), "row-2")
    XCTAssertTrue(small.delivered(2))
    XCTAssertFalse(small.delivered(0))
    let refused = try newPages()
    XCTAssertThrowsError(try read(refused, nil, 1))
    XCTAssertFalse(refused.delivered(2))
    _ = try read(refused, nil, 8192)
    XCTAssertTrue(refused.complete)
  }

  func testEmptyPageNeedsSuccessfulDelivery() throws {
    for (limits, unreadable) in [([], false), (["maxElements"], false), ([], true)] {
      let pages = StatePages(lease: "lease", app: "app", window: "window", snapshot: "obs", windows: [],
        options: try StateOptions([:]), order: [], limits: limits, unreadable: unreadable)
      XCTAssertFalse(pages.finished)
      XCTAssertThrowsError(try read(pages, nil, 1))
      XCTAssertFalse(pages.finished)
      let value = try read(pages, nil, 8192)
      XCTAssertTrue(pages.finished)
      XCTAssertEqual(pages.complete, limits.isEmpty && !unreadable)
      XCTAssertEqual(value["truncated"] as? Bool, !pages.complete)
    }
  }

  func testSummaryOnAnyPageSurvivesDeliveryAndReplay() throws {
    for summarized in [0, 1, 4] {
      let pages = try newPages()
      var cursor: String?
      var replay: String?
      for offset in 0...4 {
        let budget = offset == summarized ? 600 : 712
        let value = try read(pages, cursor, budget)
        let row = try Wire.object(Data(value.string("tree").utf8))
        XCTAssertEqual(row["summarized"] as? Bool == true, offset == summarized)
        if offset == summarized { replay = cursor }
        cursor = value["nextCursor"] as? String
      }
      XCTAssertNil(cursor)
      XCTAssertTrue(pages.finished)
      XCTAssertFalse(pages.complete)
      if let replay {
        let value = try read(pages, replay, 8192)
        XCTAssertEqual(try Wire.object(Data(value.string("tree").utf8))["summarized"] as? Bool, true)
        XCTAssertTrue(pages.finished)
        XCTAssertFalse(pages.complete)
      }
    }
  }

  func testEscapedRowsSplitBeforeTheLastRecordOnlyWhenNecessary() throws {
    let suffix = String(repeating: "<|x|>\\\"\n", count: 64)
    let full = try read(try newPages(), nil, 65536, suffix: suffix)
    let data = try JSONSerialization.data(withJSONObject: full, options: [.withoutEscapingSlashes])
    let text = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "<", with: "\\u003c")
    let exact = try JSONSerialization.data(withJSONObject: text,
      options: [.fragmentsAllowed, .withoutEscapingSlashes]).count
    XCTAssertEqual(try read(try newPages(), nil, exact, suffix: suffix) as NSDictionary, full as NSDictionary)
    XCTAssertEqual(full["truncated"] as? Bool, false)
    let pages = try newPages()
    let first = try read(pages, nil, exact - 1, suffix: suffix)
    let rows = try XCTUnwrap(first["tree"] as? String).split(separator: "\n")
    XCTAssertEqual(rows.count, 4)
    XCTAssertFalse(pages.delivered(4))
    let cursor = try first.string("nextCursor")
    let last = try read(pages, cursor, exact - 1, suffix: suffix)
    XCTAssertEqual(try Wire.object(Data(last.string("tree").utf8)).string("elementId"), "row-4")
    XCTAssertNil(last["nextCursor"])
    XCTAssertTrue(pages.delivered(4))
    XCTAssertTrue(pages.finished)
    XCTAssertEqual(try read(pages, cursor, exact, suffix: suffix) as NSDictionary, last as NSDictionary)
  }

  func testRepeatedCursorPreservesPageAndRawWireFrame() throws {
    let pages = try newPages()
    var cursor: String?
    let work = AuthenticatedLane(key: SymmetricKey(size: .bits256),
      transcript: Data(repeating: 0, count: 32), channel: .work)
    for (offset, index) in [2, 0, 1, 3, 4].enumerated() {
      XCTAssertFalse(pages.delivered(index))
      let value = try read(pages, cursor, 712)
      let text = try XCTUnwrap(value["tree"] as? String)
      guard !text.contains("\n") else { return XCTFail("Delivered multiple rows above the model budget") }
      let row = try Wire.object(Data(text.utf8))
      XCTAssertEqual(try row.number("position"), index)
      XCTAssertEqual(try row.object("coverage").number("offset"), offset)
      XCTAssertEqual(try row.string("elementId"), "row-\(index)")
      XCTAssertEqual(try value.string("snapshotId"), "obs")
      XCTAssertTrue(pages.delivered(index))
      XCTAssertEqual(value["truncated"] as? Bool, true)
      let frame: Object = ["kind": "response", "requestId": "read", "seq": offset + 1,
        "ok": true, "payload": ["result": value]]
      let packet = try work.seal(JSONSerialization.data(withJSONObject: frame, options: [.withoutEscapingSlashes]))
      XCTAssertLessThanOrEqual(packet.count - 4, 256 * 1024)
      if let cursor {
        if offset < 4 { XCTAssertThrowsError(try read(pages, cursor, 711)) }
        XCTAssertEqual(try read(pages, cursor, 8192) as NSDictionary, value as NSDictionary)
      }
      cursor = value["nextCursor"] as? String
      XCTAssertEqual(pages.finished, offset == 4)
      XCTAssertEqual(pages.complete, offset == 4)
    }
    XCTAssertNil(cursor)
  }
}
