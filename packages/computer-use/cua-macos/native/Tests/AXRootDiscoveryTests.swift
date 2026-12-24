import ApplicationServices
import XCTest

@testable import CUAFeatures

final class AXRootDiscoveryTests: XCTestCase {
  // IDs represent opaque object identity. Neither frame nor title is a witness.
  private func roots(
    app: [Int] = [], windows: [Int] = [1], focused: Int? = nil,
    edges: [Int: [Int]] = [:], parents: [Int: Int] = [:], owners: [Int: Int] = [:],
    foreign: Set<Int> = [], check: (Int) throws -> Void = { _ in }
  ) throws -> [Int] {
    try AXRootDiscovery.scoped(
      to: 1, application: -1, appChildren: app, windows: windows, focused: focused,
      ownedRole: { node in
        try check(node)
        if foreign.contains(node) { return nil }
        if node == 0 { return kAXMenuBarRole }
        return node <= 2 ? kAXWindowRole : kAXSheetRole
      },
      links: { (parents[$0], owners[$0]) },
      children: {
        if $0 == 2 { XCTFail("Never descend into a neighboring document") }
        return edges[$0] ?? []
      })
  }

  func testOriginalObjectAcrossSourcesAndMissingOrReplacedWindow() throws {
    XCTAssertEqual(try roots(app: [0, 1, 1, 2], windows: [], focused: 2), [1])
    XCTAssertEqual(try roots(app: [0, 2], windows: [], focused: 1), [1])
    XCTAssertEqual(try roots(app: [1, 2], windows: [1, 1], focused: 1), [1])
    XCTAssertEqual(try roots(windows: [2, 1]), [1])
    XCTAssertThrowsError(try roots(app: [0, 2], windows: [], focused: 2)) {
      XCTAssertEqual($0 as? Refusal, .stale)
    }
    XCTAssertThrowsError(try roots(app: [1], focused: 1, foreign: [1]))
    XCTAssertThrowsError(try roots(owners: [1: 2]))
    XCTAssertThrowsError(try roots(parents: [1: 2]))
    XCTAssertEqual(try roots(parents: [1: -1]), [1])
    XCTAssertThrowsError(try roots(app: [1, 2], parents: [2: 1]))
    XCTAssertEqual(try roots(app: [1, 2], owners: [1: 1, 2: 2]), [1])
  }

  func testNestedSheetsRequireSameDocumentAndVerifiedParent() throws {
    XCTAssertEqual(try roots(app: [2, 3, 4, 5, 6], focused: 3,
      edges: [1: [3, 3], 3: [4]], parents: [3: 1, 4: 3, 5: 2], owners: [3: 1, 4: 1, 5: 2]),
      [1, 3, 4])
    XCTAssertEqual(try roots(app: [3, 4], focused: 3, parents: [3: 2], owners: [3: 2]), [1])
    XCTAssertThrowsError(try roots(edges: [1: [3]], parents: [3: 1], owners: [3: 2]))
    XCTAssertThrowsError(try roots(edges: [1: [3]], parents: [3: 2], owners: [3: 1]))
    XCTAssertThrowsError(try roots(edges: [1: [3]], parents: [3: 1]))
    XCTAssertThrowsError(try roots(edges: [1: [3, 4], 3: [4]],
      parents: [3: 1, 4: 1], owners: [3: 1, 4: 1]))
    XCTAssertThrowsError(try roots(edges: [1: [3], 3: [1]], parents: [3: 1], owners: [3: 1]))
    XCTAssertThrowsError(try roots(edges: [1: [3]]))
    XCTAssertThrowsError(try roots(edges: [1: [3]], foreign: [3]))
    XCTAssertThrowsError(try roots(edges: [1: [3], 3: [3]], parents: [3: 1], owners: [3: 1]))
    XCTAssertThrowsError(try roots(app: [3], parents: [3: 1], owners: [3: 1]))
    XCTAssertThrowsError(try roots(edges: [1: [2]]))
  }

  func testDiscoveryDoesNotTurnLostAccessOrCancellationIntoAbsence() {
    XCTAssertThrowsError(try roots(edges: [1: [3]]) { if $0 == 3 { throw AXPermissionDenied() } }) {
      XCTAssertTrue($0 is AXPermissionDenied)
    }
    XCTAssertThrowsError(try roots { _ in throw CancellationError() }) {
      XCTAssertTrue($0 is CancellationError)
    }
    XCTAssertThrowsError(try roots(app: [3]) { if $0 == 3 { throw Refusal.unavailable } }) {
      XCTAssertEqual($0 as? Refusal, .unavailable)
    }
  }
}
