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
    let sources = AXRootSources(appChildren: [0, 1, 1, 3], windows: [], focused: 2)
    let documents = try sources.documents { [1, 2].contains($0) ? kAXWindowRole : kAXSheetRole }
    XCTAssertEqual(documents, [1, 2])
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
    let request = try signedCall("getState", ["appHandle": "app", "windowId": "doc",
      "maxDepth": 4, "maxElements": 8, "includeMenus": true])
    let options = try StateOptions(request.params)
    XCTAssertTrue(options.includeMenus)
    XCTAssertFalse(try StateOptions(["details": true]).includeMenus)
    XCTAssertEqual(options.depth, 4)
    XCTAssertEqual(options.limit, 8)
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

  func testMenuChordNeedsOneVerifiedReceiverAndACompleteSearch() throws {
    // No creation button, no assumed menu headings, and a nested menu.
    let roles = [2: kAXMenuBarRole, 3: kAXMenuBarItemRole, 4: kAXMenuRole,
      5: kAXMenuItemRole, 6: kAXMenuRole, 7: kAXMenuItemRole, 8: kAXMenuItemRole]
    let edges = [2: [3], 3: [4], 4: [5, 8], 5: [6], 6: [7]]
    let parent = [3: 2, 4: 3, 5: 4, 6: 5, 7: 6, 8: 4]
    let request = try signedCall("pressKey", ["appHandle": "a", "key": "n", "modifiers": ["command"]])
    XCTAssertEqual(try Shortcut(params: request.params), .newDocument)
    var keys = [7: "N", 8: "v"]
    var modifiers: Any = 0
    var enabled = true
    var owner = true
    var action = true
    var titleReads = 0
    let reader = AXTreeReader<Int>(root: 1, verify: { $0 == 7 && !owner ? .invalidUIElement : .success },
      attribute: { node, name in
        switch name {
        case kAXChildrenAttribute: return (.success, edges[node] ?? [])
        case kAXRoleAttribute: return (.success, roles[node])
        case kAXParentAttribute: return (.success, parent[node])
        case kAXMenuItemCmdCharAttribute: return keys[node].map { (.success, $0) } ?? (.noValue, nil)
        case kAXMenuItemCmdModifiersAttribute: return (.success, modifiers)
        case kAXEnabledAttribute: return (.success, enabled)
        case kAXTitleAttribute: titleReads += 1; return (.success, "Renamed menu")
        default: return (.attributeUnsupported, nil)
        }
      }, count: { (.success, edges[$0]?.count ?? 0) },
      range: { (.success, Array((edges[$0] ?? [])[$1])) })
    func find(key: String = "n", receiver: Int = 1, roots: [Int] = [1], limit: Int = 12, listed: Bool = true,
      check: @escaping () throws -> Void = {}) throws -> Int {
      let scope = AXReadScope(roots: roots, listed: listed, menu: 2, receiver: receiver)
      return try scope.commandItem(key, in: reader, depth: 8, limit: limit,
        budget: AXReadBudget(recoveryCalls: limit, check: check),
        pressable: { _ in action })
    }
    XCTAssertEqual(try find(), 7)
    XCTAssertEqual(try find(key: "v"), 8)
    XCTAssertThrowsError(try find(key: "v", limit: 4))
    keys[7] = "V"
    XCTAssertThrowsError(try find(key: "v")) { XCTAssertEqual($0 as? Refusal, .ambiguous) }
    keys[7] = "N"
    XCTAssertEqual(titleReads, 0)
    XCTAssertThrowsError(try find(receiver: 9))
    XCTAssertThrowsError(try find(roots: [1, 9]))
    XCTAssertThrowsError(try find(listed: false))
    XCTAssertThrowsError(try find(limit: 4))
    XCTAssertThrowsError(try find(check: { throw CancellationError() })) { XCTAssertTrue($0 is CancellationError) }
    keys[8] = "n"
    XCTAssertThrowsError(try find()) { XCTAssertEqual($0 as? Refusal, .ambiguous) }
    keys[8] = nil
    modifiers = false
    XCTAssertThrowsError(try find())
    modifiers = 1
    XCTAssertThrowsError(try find())
    modifiers = 0
    enabled = false
    XCTAssertThrowsError(try find())
    XCTAssertThrowsError(try find(key: "v"))
    enabled = true
    owner = false
    XCTAssertThrowsError(try find())
    owner = true
    action = false
    XCTAssertThrowsError(try find())
    keys.removeAll()
    XCTAssertThrowsError(try find())
  }

  func testWindowAndMenuProjectionShareBoundsAndKeepReadEvidenceSeparate() throws {
    let roles = [1: kAXWindowRole, 2: kAXWindowRole, 3: kAXSheetRole, 4: kAXSheetRole,
      5: kAXButtonRole, 6: kAXMenuBarRole, 7: kAXMenuBarItemRole, 8: kAXMenuRole, 9: kAXMenuItemRole]
    let parents = [1: 0, 2: 0, 3: 1, 4: 3, 5: 4, 6: 0, 7: 6, 8: 7, 9: 8]
    let edges = [1: [3], 3: [4], 4: [5], 6: [7], 7: [8], 8: [9]]
    var owners = [1: 1, 2: 2, 3: 1, 4: 1, 5: 1]
    func scope(focus: Int = 1, menu: Int? = 6, listed: Bool = false) throws -> AXReadScope<Int> {
      try AXRootSources(appChildren: [1, 2, 3, 4, 6], windows: listed ? [1, 2] : [], focused: focus)
        .scope(to: 1, application: 0, menu: menu, ownedRole: { roles[$0] },
          links: { (parents[$0], owners[$0]) }, children: { edges[$0] ?? [] })
    }
    let reader = AXTreeReader<Int>(root: 1, verify: { $0 == 2 ? .invalidUIElement : .success },
      attribute: { node, name in
        switch name {
        case kAXChildrenAttribute: return (.success, edges[node] ?? [])
        case kAXRoleAttribute: return (.success, roles[node])
        case kAXWindowAttribute: return owners[node].map { (.success, $0) } ?? (.noValue, nil)
        case kAXParentAttribute: return (.success, parents[node])
        default: return (.attributeUnsupported, nil)
        }
      }, count: { (.success, edges[$0]?.count ?? 0) },
      range: { (.success, Array((edges[$0] ?? [])[$1])) })
    func project(_ scope: AXReadScope<Int>, depth: Int = 4, limit: Int = 8) throws -> AXSnapshot<Int> {
      try scope.project(reader, depth: depth, limit: limit, budget: AXReadBudget(recoveryCalls: limit),
        focusPath: [3, 4, 5]) { identity, _, position, menu in
          if menu { XCTAssertNil(position) }
          return identity.node
        }
    }
    let all = try scope()
    XCTAssertTrue(all.readOnly)
    XCTAssertTrue(try scope(menu: nil, listed: true).readOnly)
    let tree = try project(all)
    XCTAssertTrue(tree.complete)
    XCTAssertEqual(tree.controls, [1, 3, 4, 5, 6, 7, 8, 9])
    let request = try signedCall("getState", ["appHandle": "app", "windowId": "doc",
      "includeMenus": true, "maxElements": 8, "maxDepth": 4])
    let pages = StatePages(lease: "lab", app: "app", window: "doc", snapshot: "original", windows: [],
      options: try StateOptions(request.params), order: Array(tree.controls.indices),
      limits: tree.limits, unreadable: tree.hasUnreadableElements)
    var cursor: String?
    var delivered = [String]()
    repeat {
      if let cursor {
        let next = try signedCall("getState", ["appHandle": "app", "windowId": "doc", "cursor": cursor])
        XCTAssertNil(next.params["includeMenus"])
        XCTAssertTrue(pages.options.includeMenus)
        let latest = try project(all, depth: pages.options.depth, limit: pages.options.limit)
        try pages.checkCoverage(count: latest.controls.count, limits: latest.limits,
          unreadable: latest.hasUnreadableElements)
        XCTAssertEqual(latest.controls, tree.controls)
      }
      let page = try pages.read(cursor: cursor, byteLimit: 640, check: {}) { index in
        let id = tree.controls[index]
        return ["elementId": "node-\(id)", "role": roles[id]!, "label": "", "enabled": true]
      }
      XCTAssertEqual(page["snapshotId"] as? String, "original")
      // A page is JSON Lines. Object.string rejects embedded line breaks.
      delivered.append(try XCTUnwrap(page["tree"] as? String))
      cursor = page["nextCursor"] as? String
    } while cursor != nil
    XCTAssertGreaterThan(delivered.count, 1)
    XCTAssertTrue(try XCTUnwrap(delivered.last).contains(kAXMenuItemRole))
    XCTAssertTrue(pages.finished)
    XCTAssertEqual(try project(scope(focus: 2, menu: nil)).controls, [1, 3, 4, 5])
    XCTAssertThrowsError(try pages.checkCoverage(count: 4, limits: [], unreadable: false))
    let short = try project(all, limit: 5)
    XCTAssertEqual(short.controls, [1, 3, 4, 5, 6])
    XCTAssertEqual(short.limits, ["elements"])
    XCTAssertEqual(try project(all, limit: 1).controls, [1])
    let shallow = try project(all, depth: 1)
    XCTAssertEqual(shallow.controls, [1, 3, 6, 7])
    XCTAssertEqual(shallow.limits, ["depth"])
    XCTAssertThrowsError(try scope(focus: 2))
    XCTAssertThrowsError(try scope(menu: 2))
    owners[9] = 2
    XCTAssertThrowsError(try project(all))
    owners[3] = 2
    XCTAssertThrowsError(try scope(menu: nil))
  }

  func testDiscoveryDoesNotTurnLostAccessOrCancellationIntoAbsence() throws {
    XCTAssertEqual(AXNodeReader().timeout, 3)
    for budget in [nil, AXReadBudget(deadline: .now + .seconds(5))] {
      let result = try AXUIElement.checkedRead(budget: budget, setTimeout: {
        XCTAssertEqual($0, 3)
        return .success
      }) { (.success, 1) }
      XCTAssertEqual(result, 1)
    }
    var now = ContinuousClock.now
    let budget = AXReadBudget(deadline: now + .milliseconds(20), now: { now })
    XCTAssertThrowsError(try AXUIElement.checkedRead(budget: budget, setTimeout: {
      XCTAssertGreaterThan($0, 0)
      XCTAssertLessThanOrEqual($0, 0.020)
      return .success
    }) {
      now += .milliseconds(21)
      return (.success, 1)
    }) { XCTAssertEqual($0 as? Refusal, .unavailable) }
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
