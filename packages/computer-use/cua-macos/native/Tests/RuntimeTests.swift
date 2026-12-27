import AppKit
import CoreGraphics
import CryptoKit
import XCTest

@testable import CUAFeatures

final class RuntimeTests: XCTestCase {
  private func tree(
    children: [Int: [Int]], roles: [Int: String] = [:],
    override: @escaping (Int, String) -> (AXError, Any?)? = { _, _ in nil }
  ) -> AXTreeReader<Int> {
    AXTreeReader(
      root: 0, verify: { _ in .success },
      attribute: { node, name in
        if let result = override(node, name) { return result }
        switch name {
        case kAXWindowAttribute: return (.success, 0)
        case kAXRoleAttribute:
          return (.success, roles[node] ?? (node == 0 ? kAXWindowRole : kAXButtonRole))
        case kAXSubroleAttribute: return (.attributeUnsupported, nil)
        case kAXParentAttribute: return (.success, children.first { $0.value.contains(node) }?.key)
        case kAXChildrenAttribute: return (.success, children[node] ?? [])
        default:
          XCTFail("Unexpected AX attribute")
          return (.failure, nil)
        }
      },
      count: { node in (.success, children[node]?.count ?? 0) },
      range: { node, indices in (.success, Array((children[node] ?? [])[indices])) })
  }

  func testAXIsolatesUnverifiedAndSecureBranchesBeforeIssuingReferences() throws {
    let reader = tree(
      children: [0: [1, 2, 3, 4, 5], 1: [6], 2: [7], 3: [8]],
      roles: [1: kAXGroupRole, 2: kAXTextFieldRole, 3: kAXTextFieldRole]
    ) { node, name in
      if [6, 7, 8].contains(node) { XCTFail("Read inside excluded branch") }
      if name == kAXSubroleAttribute {
        switch node {
        case 1, 2: return (.failure, nil)  // -25200
        case 3: return (.success, kAXSecureTextFieldSubrole)
        case 4: return (.noValue, nil)
        default: break
        }
      }
      if name == kAXWindowAttribute && node == 5 { return (.success, 99) }
      return nil
    }
    let snapshot = try reader.snapshot(depth: 4, limit: 20) { node, _, _ in node }
    XCTAssertEqual(snapshot.controls, [0, 4])
    XCTAssertFalse(snapshot.complete)
    XCTAssertTrue(snapshot.hasUnreadableElements)
    XCTAssertEqual(snapshot.limits, [])
  }

  func testAXRootFailurePermissionAndSiblingTimeout() throws {
    for status: AXError in [.invalidUIElement, .cannotComplete, .apiDisabled] {
      let reader = tree(children: [0: [1]]) { node, name in
        if status == .apiDisabled {
          return node == 1 && name == kAXSubroleAttribute ? (status, nil) : nil
        }
        return node == 0 && name == kAXRoleAttribute ? (status, nil) : nil
      }
      XCTAssertThrowsError(try reader.snapshot(depth: 3, limit: 10) { n, _, _ in n }) { error in
        if status == .apiDisabled {
          XCTAssertTrue(error is AXPermissionDenied)
        } else {
          XCTAssertEqual(error as? Refusal, status == .invalidUIElement ? .stale : .unavailable)
        }
      }
    }
    let reader = tree(children: [0: [1, 2, 3]]) { node, name in
      if node == 1 && name == kAXRoleAttribute { return (.cannotComplete, nil) }
      if node == 3 && name == kAXChildrenAttribute { return (.invalidUIElement, nil) }
      return nil
    }
    let partial = try reader.snapshot(depth: 3, limit: 10) { n, _, _ in n }
    XCTAssertEqual(partial.controls, [0, 2])
    XCTAssertTrue(partial.hasUnreadableElements)
  }

  func testAXLimitsAreIndependentOfUnreadableElements() throws {
    let reader = tree(children: [0: [1, 2], 1: [3]])
    let full = try reader.snapshot(depth: 2, limit: 4) { n, _, _ in n }
    XCTAssertTrue(full.complete)
    XCTAssertEqual(full.controls, [0, 1, 2, 3])
    let bounded = try reader.snapshot(depth: 1, limit: 2) { n, _, _ in n }
    XCTAssertEqual(bounded.limits, ["depth", "elements"])
    XCTAssertFalse(bounded.hasUnreadableElements)
    XCTAssertFalse(bounded.complete)
    let incomplete = tree(children: [0: [1, 2]]) { node, name in
      node == 1 && name == kAXRoleAttribute ? (.invalidUIElement, nil) : nil
    }
    let both = try incomplete.snapshot(depth: 1, limit: 2) { n, _, _ in n }
    XCTAssertEqual(both.limits, ["elements"])
    XCTAssertTrue(both.hasUnreadableElements)
  }

  func testAXRecoversSiblingsInOrderWithoutIssuingMissingReferences() throws {
    let rows = Array(1...1000)
    var repeatedWhole = false
    var large = tree(children: [0: [1001], 1001: rows], roles: [1001: kAXGroupRole]) { node, name in
      if name == kAXParentAttribute { return (.success, node == 1001 ? 0 : 1001) }
      return node == 1001 && name == kAXChildrenAttribute ? (.failure, nil) : nil
    }
    let range = large.range
    large.range = { node, indices in
      guard node == 1001 else { return range(node, indices) }
      if indices == 0..<1000 { repeatedWhole = true }
      if indices.contains(349) { return (.cannotComplete, nil) }
      return (.success, Array(rows[indices]))
    }
    let call = try signedCall("getState", ["appHandle": "app", "windowId": "doc",
      "maxDepth": 2, "maxElements": 1002])
    let options = try StateOptions(call.params)
    let budget = AXReadBudget(recoveryCalls: options.limit)
    XCTAssertEqual(try large.windowChildren(budget: budget), [1001])
    let sample = try large.project(depth: options.depth, limit: options.limit,
      budget: budget, focusPath: []) {
      row, _, position in (row: row, position: position)
    }
    XCTAssertEqual(try large.windowChildren(budget: budget), [1001])
    XCTAssertFalse(repeatedWhole)
    XCTAssertTrue(sample.hasUnreadableElements)
    let located = sample.controls.dropFirst(2)
    XCTAssertEqual(located.map(\.row.node), rows.filter { $0 != 350 })
    XCTAssertTrue(located.allSatisfy { $0.position == nil })
    XCTAssertEqual(sample.controls[1].row.unreadableChildRanges, [349..<350])
    XCTAssertTrue(located.allSatisfy { $0.row.originalIndex == $0.row.node - 1 })
    let stored = try SnapshotRows(sample.controls, limit: options.limit) { $0.row }
    XCTAssertEqual(stored[351].originalIndex, 350)
    XCTAssertFalse(stored[351].independentTarget(nil, root: 0, depth: 2))
    let pages = StatePages(lease: "lab", app: "app", window: "doc", snapshot: "snapshot",
      windows: [], options: options, order: Array(stored.indices), limits: sample.limits,
      unreadable: sample.hasUnreadableElements)
    let page = try pages.read(cursor: nil, byteLimit: 160_000, check: {}) { index in
      var row: Object = ["elementId": "id-\(stored[index].node)", "role": stored[index].role]
      stored[index].describeCoverage(in: &row)
      return row
    }
    XCTAssertEqual(page["truncated"] as? Bool, true)
    XCTAssertEqual(page["hasUnreadableElements"] as? Bool, true)
    let lines = try XCTUnwrap(page["tree"] as? String).split(separator: "\n")
    let ids = try lines.map { try Wire.object(Data($0.utf8)).string("elementId") }
    XCTAssertEqual(ids, ["id-0", "id-1001"] + rows.filter { $0 != 350 }.map { "id-\($0)" })
    let parent = try Wire.object(Data(lines[1].utf8))
    XCTAssertEqual(parent["unreadableChildRanges"] as? [[Int]], [[349, 350]])
    XCTAssertEqual(try Wire.object(Data(lines[351].utf8))["originalIndex"] as? Int, 350)
    let delta = TreeIdentity.delta(Array(stored), Array(stored.prefix(350)), complete: sample.complete,
      reference: { String($0) }) { _, _ in nil }
    XCTAssertTrue(delta.partial)
    XCTAssertEqual(delta.removed, 0)

    let children = Array(10...19)
    var reader = tree(children: [0: [1], 1: children]) { node, name in
      node == 1 && name == kAXChildrenAttribute ? (.failure, nil) : nil
    }
    reader.range = { _, indices in
      if indices.contains(4) { return (.failure, nil) }
      return (.success, Array(children[indices]))
    }
    let recovered = try reader.snapshot(depth: 2, limit: 12) { n, _, _ in n }
    XCTAssertEqual(recovered.controls, [0, 1, 10, 11, 12, 13, 15, 16, 17, 18, 19])
    XCTAssertTrue(recovered.hasUnreadableElements)
    XCTAssertEqual(recovered.limits, [])
    let bounded = try reader.snapshot(depth: 2, limit: 5) { n, _, _ in n }
    XCTAssertEqual(bounded.controls, [0, 1, 10, 11, 12])
    XCTAssertEqual(bounded.limits, ["elements"])
    XCTAssertFalse(bounded.hasUnreadableElements)
    // A missing child is still a position. It cannot fund a descendant
    // of a later sibling, or become an addressable element itself.
    var withGap = tree(children: [0: [1, 2], 1: [3, 4], 2: [5]]) { node, name in
      node == 1 && name == kAXChildrenAttribute ? (.failure, nil) : nil
    }
    let read = withGap.range
    withGap.range = { node, indices in
      if node == 1 && indices.contains(0) { return (.failure, nil) }
      return read(node, indices)
    }
    let last = try withGap.snapshot(depth: 2, limit: 5) { n, _, _ in n }
    XCTAssertEqual(last.controls, [0, 1, 2, 4])
    XCTAssertEqual(last.limits, ["elements"])
    XCTAssertTrue(last.hasUnreadableElements)
    let extra = try withGap.snapshot(depth: 2, limit: 6) { n, _, _ in n }
    XCTAssertEqual(extra.controls, [0, 1, 2, 4, 5])
    XCTAssertEqual(extra.limits, [])
    reader.count = { _ in (.cannotComplete, nil) }
    let unknown = try reader.snapshot(depth: 2, limit: 12) { n, _, _ in n }
    XCTAssertTrue(unknown.hasUnreadableElements)
    XCTAssertEqual(unknown.controls, [0, 1])
    let incomplete = try reader.project(depth: 2, limit: 12, budget: AXReadBudget(), focusPath: []) {
      row, _ in row
    }
    // An unavailable count and a verified empty list cannot share a page version.
    let empty = try tree(children: [0: [1]]).project(
      depth: 2, limit: 12, budget: AXReadBudget(), focusPath: []) { row, _ in row }
    XCTAssertNotEqual(incomplete.controls, empty.controls)

    var short = tree(children: [0: [1, 2], 1: [3, 4, 5]]) { node, name in
      node == 1 && name == kAXChildrenAttribute ? (.failure, nil) : nil
    }
    let original = short.range
    short.range = { node, range in node == 1 ? (.success, []) : original(node, range) }
    let invalid = try short.project(depth: 2, limit: 6, budget: AXReadBudget(), focusPath: []) { row, _ in row }
    XCTAssertEqual(invalid.controls.map(\.node), [0, 1, 2])
    XCTAssertTrue(invalid.hasUnreadableElements)
    XCTAssertEqual(invalid.controls[1].unreadableChildRanges, [0..<3])
  }

  func testAXDiscardsChangedRangesAndStopsOnPermissionLoss() throws {
    var reader = tree(children: [0: [1], 1: [2, 3]]) { node, name in
      node == 1 && name == kAXChildrenAttribute ? (.cannotComplete, nil) : nil
    }
    var order = [2, 3]
    reader.range = { _, indices in
      defer { order.reverse() }
      return (.success, Array(order[indices]))
    }
    let moved = try reader.snapshot(depth: 2, limit: 4) { n, _, _ in n }
    XCTAssertEqual(moved.controls, [0, 1])
    XCTAssertTrue(moved.hasUnreadableElements)
    reader.range = { _, indices in (.success, Array([2, 3][indices])) }
    var size = 2
    reader.count = { _ in
      defer { size = 1 }
      return (.success, size)
    }
    let shrunk = try reader.snapshot(depth: 2, limit: 4) { n, _, _ in n }
    XCTAssertEqual(shrunk.controls, [0, 1])
    XCTAssertTrue(shrunk.hasUnreadableElements)
    reader.range = { _, _ in (.apiDisabled, nil) }
    XCTAssertThrowsError(try reader.snapshot(depth: 2, limit: 4) { n, _, _ in n }) {
      XCTAssertTrue($0 is AXPermissionDenied)
    }
    reader.count = { _ in (.apiDisabled, nil) }
    XCTAssertThrowsError(try reader.snapshot(depth: 2, limit: 4) { n, _, _ in n }) {
      XCTAssertTrue($0 is AXPermissionDenied)
    }
    // Change the recovered branch only once traversal has left its parent.
    for change in ["role", "owner", "parent", "secure", "short", "count", "order", "permission"] {
      var leftParent = false
      let rows = [3, 4, 5, 6, 7, 8]
      var current = tree(children: [0: [1, 2], 1: rows, 2: [9]]) { node, name in
        if node == 2 { leftParent = true }
        if node == 1 && name == kAXChildrenAttribute { return (.cannotComplete, nil) }
        guard leftParent && node == 1 else { return nil }
        switch (change, name) {
        case ("role", kAXRoleAttribute): return (.success, kAXGroupRole)
        case ("owner", kAXWindowAttribute): return (.success, 99)
        case ("parent", kAXParentAttribute): return (.success, 2)
        case ("secure", kAXSubroleAttribute): return (.success, kAXSecureTextFieldSubrole)
        case ("permission", kAXRoleAttribute): return (.apiDisabled, nil)
        default: return nil
        }
      }
      let read = current.range
      current.range = { node, indices in
        guard node == 1 else { return read(node, indices) }
        if indices.contains(2) { return (.failure, nil) }
        if leftParent && change == "short" { return (.success, []) }
        if leftParent && change == "order" { return (.success, Array([4, 3, 5, 6, 7, 8][indices])) }
        return read(node, indices)
      }
      let count = current.count
      current.count = { node in
        if leftParent && node == 1 && change == "count" { return (.success, 7) }
        return count(node)
      }
      func capture() throws -> AXSnapshot<Int> {
        try current.project(depth: 2, limit: 10, budget: AXReadBudget(), focusPath: []) { row, _ in row.node }
      }
      if change == "permission" {
        XCTAssertThrowsError(try capture()) { XCTAssertTrue($0 is AXPermissionDenied) }
      } else {
        let invalid = try capture()
        XCTAssertTrue(invalid.hasUnreadableElements)
        XCTAssertTrue(invalid.controls.contains(9))
        XCTAssertTrue(rows.allSatisfy { !invalid.controls.contains($0) }, change)
      }
    }
  }

  func testAXWindowRequiresAllDirectChildrenToRuleOutSheets() throws {
    var reader = tree(children: [0: [1, 2]]) { node, name in
      node == 0 && name == kAXChildrenAttribute ? (.failure, nil) : nil
    }
    XCTAssertEqual(try reader.windowChildren(budget: AXReadBudget()), [1, 2])
    reader.range = { _, indices in
      indices.contains(0) ? (.failure, nil) : (.success, [2])
    }
    XCTAssertThrowsError(try reader.windowChildren(budget: AXReadBudget()))
    let missing = tree(children: [:]) { _, name in
      name == kAXChildrenAttribute ? (.noValue, nil) : nil
    }
    XCTAssertThrowsError(try missing.windowChildren(budget: AXReadBudget()))
    let wide = tree(children: [0: Array(1...5000)])
    XCTAssertEqual(try wide.windowChildren(budget: AXReadBudget()), Array(1...5000))
    let oversized = tree(children: [0: Array(1...100_001)])
    XCTAssertThrowsError(try oversized.windowChildren(budget: AXReadBudget()))
    var changed = false
    var replaced = tree(children: [0: [1, 2]]) { node, name in
      if node == 0 && name == kAXChildrenAttribute { return (.failure, nil) }
      if node == 0 && name == kAXRoleAttribute && changed { return (.success, kAXSheetRole) }
      return nil
    }
    let original = replaced.range
    replaced.range = { node, range in
      changed = true
      return original(node, range)
    }
    XCTAssertThrowsError(try replaced.windowChildren(budget: AXReadBudget())) {
      XCTAssertEqual($0 as? Refusal, .stale)
    }
  }

  func testAXPathRechecksUniquePositionAcrossPagesBeforeWriting() throws {
    let siblings = Array(1...5000)
    var reader = tree(children: [0: siblings])
    func position() throws -> Int {
      try reader.verifiedPosition(of: 5000, in: 0, budget: AXReadBudget())
    }
    reader.range = { _, indices in
      guard indices.count <= 500 else { return (.cannotComplete, nil) }
      return (.success, Array(siblings[indices]))
    }
    XCTAssertEqual(try position(), 4999)
    reader = tree(children: [0: [5000] + siblings])
    XCTAssertThrowsError(try position())
    reader = tree(children: [0: Array(1...100_001)])
    XCTAssertThrowsError(try position())
    reader = tree(children: [0: siblings])
    var reordered = siblings
    reader.range = { _, indices in
      defer { if indices.upperBound == siblings.count { reordered.swapAt(0, 1) } }
      return (.success, Array(reordered[indices]))
    }
    XCTAssertThrowsError(try position())
    reader.range = { _, indices in (.success, Array(siblings[indices].dropLast())) }
    XCTAssertThrowsError(try position())
    reader.range = { _, _ in (.apiDisabled, nil) }
    XCTAssertThrowsError(try position()) { XCTAssertTrue($0 is AXPermissionDenied) }
    reader = tree(children: [0: siblings])
    var cancelled = false
    reader.range = { _, indices in
      cancelled = true
      return (.success, Array(siblings[indices]))
    }
    let budget = AXReadBudget { if cancelled { throw CancellationError() } }
    XCTAssertThrowsError(try reader.verifiedPosition(of: 5000, in: 0, budget: budget)) {
      XCTAssertTrue($0 is CancellationError)
    }
  }

  func testAXRecoverySharesBudgetAndHonorsCancellation() throws {
    var cancelled = false
    var reader = tree(children: [0: [1, 2], 1: [3, 4], 2: [5, 6]]) { node, name in
      [1, 2].contains(node) && name == kAXChildrenAttribute ? (.failure, nil) : nil
    }
    let partial = try reader.snapshot(depth: 3, limit: 7, budget: AXReadBudget(calls: 21)) {
      n, _, _ in n
    }
    XCTAssertTrue(partial.hasUnreadableElements)
    XCTAssertFalse(partial.controls.isEmpty)
    XCTAssertLessThan(partial.controls.count, 7)
    XCTAssertEqual(partial.limits, [])
    let closing = AXReadBudget(deadline: .now + .milliseconds(250))
    closing.reserved = 1
    XCTAssertThrowsError(try closing.spend())
    closing.reserved = 0
    XCTAssertNoThrow(try closing.spend())
    let expired = AXReadBudget(deadline: .now - .seconds(1))
    XCTAssertThrowsError(try reader.snapshot(depth: 3, limit: 7, budget: expired) { n, _, _ in n })
    {
      XCTAssertEqual($0 as? Refusal, .unavailable)
    }
    reader.range = { _, _ in
      cancelled = true
      return (.failure, nil)
    }
    let budget = AXReadBudget { if cancelled { throw Refusal.forbidden } }
    XCTAssertThrowsError(try reader.snapshot(depth: 3, limit: 7, budget: budget) { n, _, _ in n }) {
      XCTAssertEqual($0 as? Refusal, .forbidden)
    }
    for failure in [CancellationError() as Error, Refusal.forbidden, AXPermissionDenied()] {
      var revoked = false
      reader.range = { _, _ in
        XCTAssertFalse(revoked)
        revoked = true
        return (.cannotComplete, nil)
      }
      let shared = AXReadBudget { if revoked { throw failure } }
      XCTAssertThrowsError(try reader.snapshot(depth: 3, limit: 7, budget: shared) { n, _, _ in n }) {
        XCTAssertEqual(ObjectIdentifier(type(of: $0)), ObjectIdentifier(type(of: failure)))
        if let refusal = failure as? Refusal { XCTAssertEqual($0 as? Refusal, refusal) }
      }
    }
  }

  func testAXRecoveryCountsOnlyExtraRequestsAndIsolatesExhaustedParents() throws {
    var normal = 0
    let width = 1100
    var reader = tree(children: [0: Array(1...width), width: [2000, 2001]]) { node, name in
      normal += 1
      if name == kAXParentAttribute { return (.success, node > width ? width : 0) }
      if node == width && name == kAXChildrenAttribute {
        XCTAssertGreaterThan(normal, 4096)
        return (.cannotComplete, nil)
      }
      return nil
    }
    let budget = AXReadBudget(recoveryCalls: 12)
    let full = try reader.project(depth: 2, limit: width + 3, budget: budget, focusPath: []) {
      row, _, position in (node: row.node, index: position?.index)
    }
    XCTAssertTrue(full.complete)
    XCTAssertEqual(full.controls.last?.index, 1)
    XCTAssertEqual(full.controls.last?.node, 2001)
    XCTAssertGreaterThan(budget.recoveryCalls, 0)
    XCTAssertLessThan(budget.recoveryCalls, 12)
    // Two singletons after a failed bulk read. Discovery and replay each
    // need two ranges and a count, including at the exact budget boundary.
    for allowance in [5, 6] {
      let edge = AXReadBudget(recoveryCalls: allowance)
      let result = try reader.project(depth: 2, limit: width + 3, budget: edge, focusPath: []) { row, _ in row }
      XCTAssertEqual(edge.recoveryCalls, 0)
      XCTAssertEqual(result.complete, allowance == 6)
      XCTAssertEqual(result.controls.contains { $0.node == 2001 }, allowance == 6)
    }

    let call = try signedCall("getState", ["appHandle": "app", "windowId": "doc",
      "maxElements": 12, "maxDepth": 2])
    let options = try StateOptions(call.params)
    var extra = 0
    reader = tree(children: [0: [1, 2, 3], 1: Array(10...15), 2: [20], 3: [30]]) { node, name in
      if node == 1 || node == 2, name == kAXChildrenAttribute { return (.failure, nil) }
      return nil
    }
    let count = reader.count
    reader.count = { node in
      if node == 1 || node == 2 { extra += 1 }
      return count(node)
    }
    let read = reader.range
    reader.range = { node, indices in
      if node == 1 || node == 2 {
        extra += 1
        return (.failure, nil)
      }
      return read(node, indices)
    }
    let shared = AXReadBudget(recoveryCalls: options.limit)
    let partial = try reader.project(depth: options.depth, limit: options.limit, budget: shared, focusPath: []) {
      row, _, position in (row: row, position: position)
    }
    XCTAssertLessThanOrEqual(extra, options.limit)
    XCTAssertEqual(shared.recoveryCalls, 0)
    XCTAssertTrue(partial.hasUnreadableElements)
    XCTAssertTrue(partial.limits.contains("recovery"))
    let good = try XCTUnwrap(partial.controls.first { $0.row.node == 30 })
    XCTAssertTrue(good.row.independentTarget(good.position, root: 0, depth: 2))
    try reader.revalidate(XCTUnwrap(good.position), node: 30, role: kAXButtonRole, depth: 2, budget: shared)
    let virtual = tree(children: [0: [1], 1: Array(2...100)], roles: [1: kAXTableRole]) { node, name in
      if name == kAXSelectedRowsAttribute { return (.success, [Int]()) }
      if node == 1 && name == kAXChildrenAttribute { XCTFail("Read whole virtual list") }
      return nil
    }
    let paged = try virtual.project(depth: 2, limit: 4, budget: shared, focusPath: []) { row, _ in row }
    XCTAssertEqual(paged.controls.map(\.node), [0, 1, 2, 3])
    XCTAssertEqual(paged.limits, ["elements"])
    XCTAssertFalse(paged.hasUnreadableElements)
    var reordered = false
    let direct = tree(children: [0: [1, 2, 3]]) { node, name in
      if node == 3 { reordered = true }
      if node == 0 && name == kAXChildrenAttribute && reordered { return (.success, [1, 3, 2]) }
      return nil
    }
    let stale = try direct.project(depth: 1, limit: 2, budget: shared, focusPath: [3]) { row, _ in row }
    XCTAssertTrue(stale.hasUnreadableElements)
    XCTAssertFalse(stale.controls.contains { $0.node == 3 && $0.originalIndex != nil })
  }

  func testAXRecoveryTimeAccumulatesOnlyDuringRecoveryAndCapsEachMessage() throws {
    var now = ContinuousClock.now
    var timeout: Float = 0
    var extra = [Int]()
    var reader = tree(children: [0: [1, 2, 3, 4], 1: [5], 2: [6], 3: [7], 4: [8]]) { node, name in
      if node == 0 && name == kAXChildrenAttribute { now += .seconds(4) }
      if (1...3).contains(node), name == kAXChildrenAttribute { return (.failure, nil) }
      return nil
    }
    reader.setTimeout = { _, seconds in timeout = seconds; return .success }
    reader.count = { node in
      extra.append(node)
      if node == 1 { now += .milliseconds(2950) }
      if node == 2 {
        XCTAssertGreaterThan(timeout, 0)
        XCTAssertLessThanOrEqual(timeout, 0.05)
        now += .milliseconds(51)
      }
      return (.cannotComplete, nil)
    }
    let shared = AXReadBudget(recoveryCalls: 9, deadline: now + .seconds(10), now: { now })
    let sample = try reader.snapshot(depth: 2, limit: 9, budget: shared) { node, _, _ in node }
    XCTAssertEqual(extra, [1, 2])
    XCTAssertEqual(sample.controls, [0, 1, 2, 3, 4, 8])
    XCTAssertTrue(sample.limits.contains("recovery"))
    XCTAssertTrue(sample.hasUnreadableElements)

    // A permission failure cannot be downgraded to a local timeout.
    reader.count = { _ in
      now += .seconds(3)
      return (.apiDisabled, nil)
    }
    let revoked = AXReadBudget(recoveryCalls: 9, deadline: now + .seconds(10), now: { now })
    XCTAssertThrowsError(try reader.snapshot(depth: 2, limit: 9, budget: revoked) { n, _, _ in n }) {
      XCTAssertTrue($0 is AXPermissionDenied)
    }
    reader.count = { _ in (.invalidUIElement, nil) }
    let replaced = AXReadBudget(recoveryCalls: 9, deadline: now + .seconds(10), now: { now })
    XCTAssertThrowsError(try reader.snapshot(depth: 2, limit: 9, budget: replaced) { n, _, _ in n }) {
      XCTAssertEqual($0 as? Refusal, .stale)
    }

    let end = now + .milliseconds(390)
    let closing = AXReadBudget(deadline: end, now: { now })
    closing.reserved = 1
    var leaf = tree(children: [:])
    leaf.setTimeout = { _, seconds in
      XCTAssertGreaterThan(seconds, 0)
      XCTAssertLessThanOrEqual(seconds, 0.04)
      return .success
    }
    XCTAssertTrue(try leaf.snapshot(depth: 1, limit: 1, budget: closing) { n, _, _ in n }.complete)
    now = end
    XCTAssertThrowsError(try leaf.snapshot(depth: 1, limit: 1, budget: closing) { n, _, _ in n })
  }

  #if DEBUG
    // Opt-in, read-only check. Never print window labels, text or the AX result.
    @MainActor
    func testNotesAXCaptureKeepsVerifiedControls() throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_NOTES_AX"] == "1")
      let app = try XCTUnwrap(
        NSRunningApplication.runningApplications(
          withBundleIdentifier: "com.apple.Notes"
        ).first)
      let process = try XCTUnwrap(ProcessRef(app))
      let fence = SessionFence()
      try fence.open("lab", 1)
      let desktop = try Desktop(process: process, ownedSample: false,
        access: fence, model: true, authorizedDesktop: true)
      let front = NSWorkspace.shared.frontmostApplication
      let rows = try desktop.listWindows(baseline: "read", deadline: .now + .seconds(4), check: {})
      if ProcessInfo.processInfo.environment["AGH_CUA_NOTES_NO_WINDOW"] == "1" {
        XCTAssertTrue(desktop.windows.isEmpty)
        let layers = try WindowLayer.inventory(pid: process.pid).filter { $0.layer == 0 && !$0.bounds.isEmpty }
        XCTAssertEqual(rows.count, layers.count)
        if let first = rows.first {
          let token = try first.string("windowId")
          let state = try desktop.perform("getState", ["windowId": token])
          XCTAssertEqual(state["tree"] as? String, "")
          XCTAssertEqual(state["hasUnreadableElements"] as? Bool, true)
          XCTAssertNil(desktop.windowSnapshot)
          XCTAssertThrowsError(try desktop.windowStore.readable(token))
          XCTAssertTrue(desktop.windows.isEmpty)
          XCTAssertEqual((state["windows"] as? [Object])?.count, rows.count)
        }
        XCTAssertTrue(desktop.observations.isEmpty)
        XCTAssertEqual(front, NSWorkspace.shared.frontmostApplication)
        return
      }
      let target = try XCTUnwrap(desktop.windows.keys.first)
      let data = try desktop.perform("getState", ["windowId": target, "maxDepth": 4, "maxElements": 45])
      XCTAssertEqual(data["truncated"] as? Bool, true)
      XCTAssertTrue(try XCTUnwrap(desktop.observations[target]).restrictedWrite)
      try desktop.perform("getState", ["windowId": target, "details": true])
      let observation = try XCTUnwrap(desktop.observations[target])
      let commands = observation.elements.filter {
        NewDocument.matches(role: $0.control.role, label: $0.label)
      }
      XCTAssertEqual(commands.count, 1)
      let button = try XCTUnwrap(commands.first)
      try observation.checkTreePath(button)
      _ = try NewDocument(button, shortcut: false)
      XCTAssertTrue(observation.elements.contains { $0.control.role == kAXTextAreaRole })
      if !observation.complete || observation.window.window.ax.read(kAXDocumentAttribute) == nil {
        let editor = try XCTUnwrap(observation.elements.first { $0.control.role == kAXTextAreaRole })
        XCTAssertFalse(try XCTUnwrap(editor.value).isEmpty)
        XCTAssertNotNil(editor.text)
        XCTAssertNotNil(DocumentRows.before(observation))
      }
    }

    @MainActor
    func testNewTextEditDocument() throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_TEXTEDIT"] == "1")
      try XCTSkipUnless(AXIsProcessTrusted(), "The test process needs Accessibility access")
      let editor = try TextEditDocument.open()
      let window = try XCTUnwrap(editor.windows().first)
      defer {
        if (try? editor.windows().count) == 1,
          (window.ax.read(kAXEditedAttribute) as? Bool) != true
        {
          _ = try? editor.validate().terminate()
        }
      }
      let tree = try window.snapshotResult(depth: 10, limit: 200)
      XCTAssertTrue(tree.complete)
      XCTAssertFalse(try window.snapshotResult(depth: 10, limit: 1).complete)
      let fields = tree.controls.filter { $0.role == kAXTextAreaRole }
      XCTAssertEqual(fields.count, 1)
      let field = try XCTUnwrap(fields.first)
      XCTAssertEqual(field.node.read(kAXValueAttribute) as? String, "")
      var editable = DarwinBoolean(false)
      XCTAssertEqual(
        AXUIElementIsAttributeSettable(field.node, kAXValueAttribute as CFString, &editable),
        .success)
      XCTAssertTrue(editable.boolValue)
      if ProcessInfo.processInfo.environment["AGH_CUA_TEXTEDIT_WRITE"] == "1" {
        let identity = try WindowIdentity(window)
        try field.replace(
          expected: "", newValue: "月照江心\n\n风吹灯影", beforeSend: { try identity.check() })
        XCTAssertEqual(field.node.read(kAXValueAttribute) as? String, "月照江心\n\n风吹灯影")
      }
    }
  #endif

  func testWindowMaskUsesTopLeftCoordinatesAndRejectsOutsideRectangles() throws {
    let buffer = try XCTUnwrap(
      CGContext(
        data: nil, width: 100, height: 100, bitsPerComponent: 8, bytesPerRow: 400,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    let full = CGRect(x: 0, y: 0, width: 100, height: 100)
    buffer.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
    buffer.fill(full)
    let image = try XCTUnwrap(buffer.makeImage())
    let window = CGRect(x: -100, y: 20, width: 200, height: 200)
    let safe = try maskedWindow(
      image, bounds: window, reveal: CGRect(x: -80, y: 40, width: 40, height: 40))
    buffer.draw(safe, in: full)
    let bytes = try XCTUnwrap(buffer.data?.assumingMemoryBound(to: UInt8.self))
    for y in 0..<100 {
      for x in 0..<100 {
        let offset = (y * 100 + x) * 4
        if x == 20 && y == 20 { XCTAssertEqual(bytes[offset], 255) }
        if !(10..<30).contains(x) || !(10..<30).contains(y) {
          guard bytes[offset] == bytes[offset + 1] else { return XCTFail("Exposed outside mask") }
        }
      }
    }
    XCTAssertThrowsError(try maskedWindow(image, bounds: window, reveal: full))
  }

  func testExactSelection() throws {
    let value = "🥑\n👩🏽‍💻!"
    XCTAssertEqual(
      try selectionRange("👩🏽‍💻", in: value, selection: .text), NSRange(location: 3, length: 7))
    XCTAssertEqual(
      try selectionRange("👩🏽‍💻", in: value, selection: .after), NSRange(location: 10, length: 0))
    for (text, part) in [("aaa", "aa"), ("a", ""), ("👩🏽‍💻", "💻"), ("abc", "z")] {
      XCTAssertThrowsError(try selectionRange(part, in: text, selection: .before))
    }
  }

  func testOperationIsConsumedBeforeFailureAndCannotBeReplayed() throws {
    var ledger = OperationLedger()
    for _ in 0...3 {
      let id = ref()
      try ledger.consume(id)
      XCTAssertThrowsError(try ledger.consume(id.lowercased())) {
        XCTAssertEqual(DiagnosticSession.failureCode($0), "INVALID_REQUEST")
      }
    }
    XCTAssertThrowsError(try ledger.consume("bad-id"))
    XCTAssertTrue(Permissions.denied.allowed.isEmpty)
  }
}

extension RuntimeTests {
  func testFocusPathWinsOverWideBranchesWithoutTrustingForeignChildren() throws {
    let reader = tree(children: [0: Array(1...250), 250: [251, 252], 252: [253]])
    let sample = try reader.snapshot(depth: 12, limit: 4, focusPath: [250, 252, 253]) { n, _, _ in n
    }
    XCTAssertEqual(sample.controls, [0, 250, 252, 253])
    XCTAssertEqual(sample.limits, ["elements"])
    let bounded = try reader.snapshot(depth: 1, limit: 2, focusPath: [250, 252, 253]) { n, _, _ in n
    }
    XCTAssertEqual(bounded.controls, [0, 250])
    XCTAssertEqual(bounded.limits, ["depth", "elements"])
    let foreign = try reader.snapshot(depth: 2, limit: 3, focusPath: [251]) { n, _, _ in n }
    XCTAssertFalse(foreign.controls.contains(251))
    XCTAssertFalse(foreign.complete)
  }

  func testBoundedPriorityPreservesNestedEditorBeforeSiblingTimeouts() throws {
    var children = [0: Array(1...200)]
    for n in 200...210 { children[n] = [n + 1] }
    let reader = tree(children: children, roles: [211: kAXTextAreaRole])
    let path = Array(200...211)
    let result = try reader.snapshot(
      depth: 12, limit: 200, budget: AXReadBudget(calls: 120), focusPath: path
    ) { n, _, _ in n }
    XCTAssertEqual(result.controls.filter { $0 >= 200 }, path)
    XCTAssertLessThanOrEqual(result.controls.count, 200)
    let fullBudget = try reader.snapshot(depth: 12, limit: 200, focusPath: path) { n, _, _ in n }
    XCTAssertEqual(fullBudget.controls.count, 200)
    XCTAssertEqual(fullBudget.controls.filter { $0 >= 200 }, path)
    XCTAssertFalse(fullBudget.complete)
    XCTAssertFalse(result.complete)
    let strict = try reader.snapshot(depth: 3, limit: 4, focusPath: path) { n, _, _ in n }
    XCTAssertEqual(strict.controls, [0, 200, 201, 202])
    XCTAssertEqual(try reader.snapshot(depth: 12, limit: 201) { n, _, _ in n }.controls.count, 201)
    XCTAssertEqual(try reader.snapshot(depth: 13, limit: 200) { n, _, _ in n }.controls.count, 200)
    for (depth, limit) in [(12, 100_001), (513, 200), (0, 1), (1, 0), (-1, 1), (1, -1)] {
      XCTAssertThrowsError(try reader.snapshot(depth: depth, limit: limit) { n, _, _ in n })
    }
    let small = tree(children: [0: [1, 2], 1: [3], 2: [4]])
    let ordered = try small.snapshot(depth: 3, limit: 5, focusPath: [2, 4]) { n, _, _ in n }
    XCTAssertEqual(ordered.controls, [0, 1, 2, 3, 4])
    XCTAssertTrue(ordered.complete)
  }

  func testStateOptionsUseNativeLimitsAndKeepExplicitSmallerRequests() throws {
    let defaults = try StateOptions([:])
    XCTAssertEqual(defaults.limit, 5000)
    XCTAssertEqual(defaults.depth, 50)
    for (count, depth) in [(1, 1), (201, 13), (5000, 50), (100_000, 512)] {
      let options = try StateOptions(["maxElements": count, "maxDepth": depth])
      XCTAssertEqual(options.limit, count)
      XCTAssertEqual(options.depth, depth)
    }
    for (count, depth) in [(100_001, 1), (1, 513), (0, 1), (1, 0), (-1, 1), (1, -1)] {
      XCTAssertThrowsError(try StateOptions(["maxElements": count, "maxDepth": depth]))
    }
  }

  func testStatePagesKeepStableReferencesUnderEscapedUTF8Limits() throws {
    let pages = StatePages(
      lease: "lease", app: "app", window: "window", snapshot: "snapshot", windows: [],
      options: try StateOptions(["details": true]), order: [0, 4, 1, 2, 3, 5],
      limits: [], unreadable: false)
    let content = String(repeating: "汉字🪶\n\\\"", count: 12)
    func page(_ cursor: String? = nil, bytes: Int = 940) throws -> Object {
      try pages.read(cursor: cursor, byteLimit: bytes, check: {}) { index in
        ["elementId": "row-\(index)", "role": "AXButton", "enabled": true, "depth": 1,
          "label": content]
      }
    }
    func rows(_ result: Object) throws -> [Object] {
      try XCTUnwrap(result["tree"] as? String).split(separator: "\n").map {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0.utf8)) as? Object)
      }
    }
    XCTAssertThrowsError(try page("forged"))
    XCTAssertThrowsError(try pages.checkCoverage(count: 5, limits: [], unreadable: false))
    XCTAssertThrowsError(try pages.checkCoverage(count: 6, limits: ["depth"], unreadable: false))
    XCTAssertThrowsError(try pages.checkCoverage(count: 6, limits: [], unreadable: true))
    XCTAssertThrowsError(try page(bytes: 1))
    XCTAssertFalse(pages.delivered(0))
    var result = try page()
    XCTAssertTrue(pages.delivered(0))
    XCTAssertFalse(pages.delivered(5))
    var ids = [String]()
    var cursors = Set<String>()
    while true {
      let size = try JSONSerialization.data(withJSONObject: result, options: [.withoutEscapingSlashes]).count
      XCTAssertLessThanOrEqual(size, 940)
      XCTAssertTrue(try XCTUnwrap(result["truncated"] as? Bool))
      XCTAssertEqual(try result.string("snapshotId"), "snapshot")
      let lines = try rows(result)
      XCTAssertFalse(lines.isEmpty)
      for line in lines {
        XCTAssertEqual(try XCTUnwrap(line["label"] as? String), content)
        ids.append(try line.string("elementId"))
      }
      guard let next = result["nextCursor"] as? String else { break }
      XCTAssertTrue(cursors.insert(next).inserted)
      XCTAssertFalse(pages.finished)
      XCTAssertThrowsError(try page("forged"))
      result = try page(next)
      let replay = try page(next, bytes: 8192)
      XCTAssertEqual(try XCTUnwrap(replay["tree"] as? String), try XCTUnwrap(result["tree"] as? String))
      XCTAssertEqual(replay["nextCursor"] as? String, result["nextCursor"] as? String)
      XCTAssertThrowsError(try page(next, bytes: 1))
    }
    XCTAssertEqual(ids, ["row-0", "row-4", "row-1", "row-2", "row-3", "row-5"])
    XCTAssertTrue(pages.finished)
    XCTAssertTrue(pages.delivered(5))
    XCTAssertFalse(pages.delivered(6))
    XCTAssertGreaterThan(cursors.count, 1)
  }

  func testStatePagesBoundOversizedRecordsAndDiscardInterruptedDelivery() throws {
    let pages = StatePages(
      lease: "lease", app: "app", window: "window", snapshot: "snapshot", windows: [],
      options: try StateOptions([:]), order: [0, 1], limits: ["elements"], unreadable: true)
    func item(_ index: Int) -> Object {
      ["elementId": "node-\(index)", "role": "AXTextArea", "enabled": true, "depth": 1,
        "label": String(repeating: "abc", count: 2000)]
    }
    XCTAssertThrowsError(try pages.read(cursor: nil, byteLimit: 1024, check: {
      throw CancellationError()
    }, row: item)) { XCTAssertTrue($0 is CancellationError) }
    XCTAssertFalse(pages.delivered(0))
    let result = try pages.read(cursor: nil, byteLimit: 1024, check: {}, row: item)
    XCTAssertTrue(try result.string("tree").contains("node-0"))
    XCTAssertFalse(try result.string("tree").contains("abc"))
    XCTAssertTrue(try result.string("tree").contains("elements"))
    XCTAssertEqual(result["truncated"] as? Bool, true)
    XCTAssertEqual(result["hasUnreadableElements"] as? Bool, true)
    XCTAssertFalse(pages.delivered(1))
    let next = try result.string("nextCursor")
    var projected = false
    XCTAssertThrowsError(try pages.read(cursor: next, byteLimit: 1024, check: {
      if projected { throw CancellationError() }
    }) { index in
      projected = true
      return item(index)
    }) { XCTAssertTrue($0 is CancellationError) }
    XCTAssertFalse(pages.delivered(1))
    XCTAssertFalse(pages.finished)
    XCTAssertTrue(pages.accepts(next))
    _ = try pages.read(cursor: next, byteLimit: 1024, check: {}, row: item)
    XCTAssertTrue(pages.finished)

    // The last summarized row uses "truncated":true, one byte shorter than false.
    func single(_ limit: Int) throws -> Object {
      let one = StatePages(
        lease: "lease", app: "app", window: "window", snapshot: "snapshot", windows: [],
        options: try StateOptions([:]), order: [0], limits: [], unreadable: false)
      return try one.read(cursor: nil, byteLimit: limit, check: {}, row: item)
    }
    let size = try JSONSerialization.data(withJSONObject: single(1024), options: [.withoutEscapingSlashes]).count
    XCTAssertThrowsError(try single(size - 1))
    XCTAssertEqual(try single(size)["truncated"] as? Bool, true)
  }

  func testAXWideTreeHonorsExactCapacityWithoutChargingRepeatedObjects() throws {
    for count in [200, 5000, 10_000, 100_000] {
      let children = [0: Array(1..<count)]
      let reader = tree(children: children) { _, name in
        name == kAXParentAttribute ? (.success, 0) : nil
      }
      let snapshot = try reader.snapshot(depth: 50, limit: count,
        budget: AXReadBudget(deadline: .now + .seconds(20))) { n, _, _ in n }
      XCTAssertTrue(snapshot.complete)
      XCTAssertEqual(snapshot.controls.count, count)
      let delta = TreeDelta.compare(snapshot.controls, Array(snapshot.controls.reversed()),
        completeBefore: true, completeAfter: true) { i, j in
        i == count - 1 && j == 0 ? "tail" : nil
      }
      XCTAssertTrue(delta.reordered)
      XCTAssertEqual(delta.updated, ["tail"])
      XCTAssertEqual(delta.added + delta.removed, 0)
      for index in [199, 200, 201, 4998, 4999, 10_000, 99_999] where index < count {
        XCTAssertEqual(snapshot.controls.dropFirst(index).first, index)
      }
    }
    let repeated = tree(children: [0: [1, 1, 2, 3]])
    let compact = try repeated.snapshot(depth: 1, limit: 4) { n, _, _ in n }
    XCTAssertEqual(compact.controls, [0, 1, 2, 3])
    XCTAssertTrue(compact.hasUnreadableElements)
    XCTAssertTrue(compact.limits.isEmpty)
    let cut = try repeated.snapshot(depth: 1, limit: 3) { n, _, _ in n }
    XCTAssertEqual(cut.controls, [0, 1, 2])
    XCTAssertEqual(cut.limits, ["elements"])
    let sliced = tree(children: [0: [1, 1, 2, 3]]) { node, name in
      node == 0 && name == kAXChildrenAttribute ? (.cannotComplete, nil) : nil
    }
    for expected in [compact, cut] {
      let recovered = try sliced.snapshot(depth: 1, limit: expected.controls.count) { n, _, _ in n }
      XCTAssertEqual(recovered.controls, expected.controls)
      XCTAssertEqual(recovered.limits, expected.limits)
      XCTAssertTrue(recovered.hasUnreadableElements)
    }
    let backEdge = tree(children: [0: [1, 2], 1: [0, 0, 3, 3, 4]]) { node, name in
      node == 1 && name == kAXChildrenAttribute ? (.failure, nil) : nil
    }
    let recovered = try backEdge.snapshot(depth: 2, limit: 5) { n, _, _ in n }
    XCTAssertEqual(recovered.controls, [0, 1, 2, 3, 4])
    XCTAssertTrue(recovered.hasUnreadableElements)
    XCTAssertEqual(recovered.limits, [])
    let cycle = tree(children: [0: [1, 2], 1: [0, 3]])
    let visited = try cycle.snapshot(depth: 3, limit: 4) { n, _, _ in n }
    XCTAssertEqual(visited.controls, [0, 1, 2, 3])
    XCTAssertTrue(visited.hasUnreadableElements)
    XCTAssertTrue(visited.limits.isEmpty)
  }

  func testObservationStoragePreservesIndicesAndAbandonsPartialConstruction() throws {
    for count in [0, 1, 255, 256, 257, 5000, 100_000] {
      let rows = try SnapshotRows(0..<count, limit: max(1, count)) { $0 * 3 }
      XCTAssertTrue(rows.elementsEqual((0..<count).lazy.map { $0 * 3 }))
      XCTAssertEqual(rows.indices, 0..<count)
      XCTAssertEqual(rows.last, count > 0 ? (count - 1) * 3 : nil)
      XCTAssertGreaterThanOrEqual(rows.storageBytes, count * MemoryLayout<Int>.stride)
      if count > 256 { XCTAssertEqual(rows[255...256].map { $0 }, [765, 768]) }
    }
    var visited = 0
    XCTAssertThrowsError(try SnapshotRows(0..<100_001, limit: 100_000) { value in
      visited += 1
      return value
    })
    XCTAssertEqual(visited, 0)
    final class Reference {}
    weak var first: Reference?
    XCTAssertThrowsError(try SnapshotRows(0..<5000, limit: 5000) { index in
      if index == 257 { throw CancellationError() }
      let ref = Reference()
      if index == 0 { first = ref }
      return ref
    }) { XCTAssertTrue($0 is CancellationError) }
    XCTAssertNil(first)
  }

  func testAXInclusiveDepthAndRevalidationBeyondTheOldAncestorLimit() throws {
    for depth in [8, 50, 100, 512] {
      var children = Dictionary(uniqueKeysWithValues: (0..<depth).map { ($0, [$0 + 1]) })
      let sample = try tree(children: children).project(depth: depth, limit: depth + 1,
        budget: AXReadBudget(), focusPath: []) { entry, _ in entry }
      XCTAssertTrue(sample.complete)
      XCTAssertEqual(sample.controls.map(\.node), Array(0...depth))
      try TreeIdentity.checkPath(depth, in: sample.controls) { $0 }
      XCTAssertThrowsError(try TreeIdentity.checkPath(depth, in: sample.controls) { row in
        if row.node == 1 { throw Refusal.stale }
        return row
      })
      children[depth] = [depth + 1]
      let cut = try tree(children: children).snapshot(depth: depth, limit: depth + 2) { _, _, d in d }
      XCTAssertEqual(cut.controls.last, depth)
      XCTAssertEqual(cut.limits, ["depth"])
    }
  }

  func testFocusedTableSelectsVerifiedTailWithinThreeSlots() throws {
    let children = [0: [1], 1: Array(2...10001)]
    var selection = [10001]
    var foreign = false
    var bulk = false
    let reader = tree(children: children, roles: [1: kAXTableRole]) { n, name in
      if n == 1 && name == kAXSelectedRowsAttribute { return (.success, selection) }
      if n == 1 && name == kAXChildrenAttribute {
        bulk = true
        return (.cannotComplete, nil)
      }
      if n == 10001 && name == kAXWindowAttribute && foreign { return (.success, 99) }
      if name == kAXIndexAttribute { return (.success, n - 2) }
      return nil
    }
    func read() throws -> [Int] {
      let sample = try reader.snapshot(
        depth: 12, limit: 3, budget: AXReadBudget(calls: 60), focusPath: [1]
      ) { n, _, _ in n }
      XCTAssertFalse(sample.complete)
      XCTAssertEqual(sample.limits, ["elements"])
      return sample.controls
    }
    XCTAssertEqual(try read(), [0, 1, 10001])
    XCTAssertFalse(bulk)
    selection = [10000]
    XCTAssertEqual(try read(), [0, 1, 10000])
    selection = [10000, 10001]
    XCTAssertEqual(try read(), [0, 1, 2])
    selection = [10001]
    foreign = true
    XCTAssertFalse(try read().contains(10001))
  }

  func testFocusedListUsesOnlyVerifiedSelectionAndRetiresChangedEdges() throws {
    var moved = false
    var wrongParent = false
    var reads = 0
    let reader = tree(children: [0: [1, 2], 2: [3, 4]], roles: [2: kAXListRole]) { node, name in
      if node == 2 && name == kAXSelectedChildrenAttribute {
        reads += 1
        return (.success, moved && reads > 1 ? [3] : [4])
      }
      if name == kAXIndexAttribute { return (.success, 0) }  // stale hint
      if node == 4 && name == kAXParentAttribute && wrongParent { return (.success, 1) }
      return nil
    }
    func capture() throws -> AXSnapshot<Int> {
      reads = 0
      return try reader.snapshot(depth: 2, limit: 3, focusPath: [2]) { n, _, _ in n }
    }
    let projected = try capture()
    XCTAssertEqual(projected.controls, [0, 2, 4])
    XCTAssertEqual(projected.limits, ["elements"])
    wrongParent = true
    XCTAssertFalse(try capture().controls.contains(4))
    wrongParent = false
    moved = true
    let changed = try capture()
    XCTAssertFalse(changed.controls.contains(4))
    XCTAssertFalse(changed.complete)
  }

  func testDeltaRejectsAmbiguousMembershipAndDoesNotAliasUpdates() throws {
    for (a, b) in [([1, 2, 2], [1, 2, 3]), ([1, 2, 3], [1, 2, 2])] {
      let delta = TreeDelta.compare(a, b, completeBefore: true, completeAfter: true) { i, _ in
        "old-\(i)"
      }
      XCTAssertTrue(delta.partial)
      XCTAssertEqual(delta.added, 0)
      XCTAssertEqual(delta.removed, 0)
      XCTAssertFalse(delta.reordered)
      XCTAssertEqual(delta.updated, ["old-0"])
    }
    let delta = TreeDelta.compare(
      [1, 2, 3, 4], [4, 5, 2, 1], completeBefore: true, completeAfter: true
    ) { i, j in
      i == 3 && j == 0 ? "old-4" : nil
    }
    XCTAssertEqual(delta.added, 1)
    XCTAssertEqual(delta.removed, 1)
    XCTAssertTrue(delta.reordered)
    XCTAssertEqual(delta.updated, ["old-4"])
    XCTAssertFalse(delta.partial)
    XCTAssertThrowsError(
      try TreeDelta.compare([1, 2], [2, 1], completeBefore: true, completeAfter: true) { _, _ in
        throw CancellationError()
      })
  }

  func testVirtualRowsSelectionMovementAndWindowIsolation() throws {
    typealias Entry = TreeIdentity<Int>
    let original = [
      Entry(node: 0, role: kAXWindowRole, parent: nil),
      Entry(node: 1, role: kAXTableRole, parent: 0, selection: [2]),
      Entry(node: 2, role: kAXRowRole, parent: 1, rowID: Data([1])),
      Entry(node: 3, role: kAXRowRole, parent: 1, rowID: Data([2])),
      Entry(node: 4, role: kAXTextFieldRole, parent: 2),
    ]
    func compare(_ next: [Entry], complete: Bool = true) -> TreeDelta {
      Entry.delta(original, next, complete: complete, reference: { "old-\($0)" }) { _, _ in nil }
    }
    var sent = [Int]()
    func attempt(_ current: [Entry]) throws {
      try Entry.checkPath(4, in: original) { old in
        guard let match = current.first(where: { $0.node == old.node }) else { throw Refusal.stale }
        return match
      }
      sent.append(4)
    }
    try attempt(original)
    let duplicateParent = original + [original[1]]
    let ambiguous = Entry.delta(original, duplicateParent, complete: false,
      reference: { "old-\($0)" }) { i, _ in i == 4 ? "editor" : nil }
    XCTAssertTrue(ambiguous.partial)
    XCTAssertTrue(ambiguous.updated.isEmpty)
    XCTAssertThrowsError(try Entry.checkPath(4, in: duplicateParent) { $0 })
    var next = original
    next[1].selection = [3]
    XCTAssertEqual(compare(next).updated, ["old-1"])
    XCTAssertThrowsError(try attempt(next))
    next = original
    next[4] = Entry(node: 4, role: kAXTextFieldRole, parent: 3)
    XCTAssertEqual(compare(next).updated, ["old-4"])
    XCTAssertFalse(compare(next).partial)
    XCTAssertFalse(compare(next, complete: false).changed)
    XCTAssertThrowsError(try attempt(next))
    for key: Data? in [nil, Data([2]), Data([9])] {
      next = original
      next[2].rowID = key
      next.remove(at: 3)
      let diff = Entry.delta(original, next, complete: true, reference: { _ in "old" }) { i, _ in
        i == 4 ? "alias" : nil
      }
      XCTAssertTrue(diff.partial)
      XCTAssertFalse(diff.changed)
      XCTAssertThrowsError(try attempt(next))
    }
    // Same fields and labels in another window must not bind the editor.
    next = original
    next[0] = Entry(node: 99, role: kAXWindowRole, parent: nil)
    next[1] = Entry(node: 1, role: kAXTableRole, parent: 99, selection: [2])
    XCTAssertTrue(compare(next).partial)
    XCTAssertThrowsError(try attempt(next))
    XCTAssertEqual(sent, [4])
    next = original
    next[1].selection = [2, 3]
    XCTAssertFalse(Entry.reliable(next))
    next = original
    next[3].rowID = next[2].rowID
    XCTAssertFalse(Entry.reliable(next))
  }

  func testTreeWaitRetiresWriteRefsOnChangeTimeoutPartialAndInterruption() throws {
    for scenario in ["change", "timeout", "partial", "cancel", "revoked"] {
      var active = ["target": "old", "other": "same-label"]
      var comparisons = [String: String]()
      func wait() throws -> TreeDelta {
        try TreeDelta.consume("target", active: &active, comparisons: &comparisons) { baseline in
          XCTAssertEqual(baseline, "old")
          if scenario == "cancel" { throw CancellationError() }
          if scenario == "revoked" { throw AXPermissionDenied() }
          return TreeDelta(
            updated: scenario == "change" ? ["old-ref"] : [], partial: scenario == "partial")
        }
      }
      if ["cancel", "revoked"].contains(scenario) {
        XCTAssertThrowsError(try wait())
      } else {
        _ = try wait()
      }
      XCTAssertEqual(active, ["other": "same-label"])
      if scenario == "timeout" {
        XCTAssertEqual(comparisons, ["target": "old"])
      } else {
        XCTAssertThrowsError(try wait())
      }
    }
    // Two distinct insertions have the same wire summary. It cannot be replayed.
    let summaries = [[1, 3, 2], [1, 2, 4]].map { nodes in
      TreeDelta.compare([1, 2], nodes, completeBefore: true, completeAfter: true) { _, _ in nil }
        .row as NSDictionary
    }
    XCTAssertEqual(summaries[0], summaries[1])
  }

  func testIncompleteDiffCannotInventDeletionOrReordering() throws {
    for (before, after) in [(true, false), (false, true), (false, false)] {
      let diff = TreeDelta.compare(
        [1, 2, 3], [3, 1, 4], completeBefore: before, completeAfter: after
      ) { _, _ in nil }
      XCTAssertTrue(diff.partial)
      XCTAssertFalse(diff.changed)
      XCTAssertEqual(diff.removed, 0)
    }
    let changed = TreeDelta.compare(
      [1, 2, 3], [3, 1, 4], completeBefore: true, completeAfter: true
    ) { i, _ in i == 2 ? "third" : nil }
    XCTAssertEqual(changed.added, 1)
    XCTAssertEqual(changed.removed, 1)
    XCTAssertTrue(changed.reordered)
    XCTAssertEqual(changed.updated, ["third"])
    XCTAssertThrowsError(
      try TreeDelta.compare([1], [1], completeBefore: true, completeAfter: true) { _, _ in
        throw AXPermissionDenied()
      })
  }

  func testSelectionRequiresUniqueLiteralContext() throws {
    let value = "🥑AB!月AB?"
    XCTAssertThrowsError(try TextWrite.selection(["text": "AB"], in: value))
    XCTAssertEqual(try TextWrite.selection(["text": "AB", "prefix": "月"], in: value),
      NSRange(location: 6, length: 2))
    XCTAssertEqual(try TextWrite.selection(["text": "AB", "suffix": "?", "selectionType": "cursor_after"],
      in: value), NSRange(location: 8, length: 0))
    XCTAssertThrowsError(try TextWrite.selection(["text": "a", "prefix": "a"], in: "aaa"))
  }
}
