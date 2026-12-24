import AppKit
import XCTest

@testable import CUAFeatures

final class ParentAXTests: XCTestCase {
  func testStepChordUsesOnlyBoundReviewActivity() {
    let fence = SessionFence()
    XCTAssertNil(fence.reviewedKeyActivity(original: 8))
    for count in [8, 9, 10] {
      fence.guarding(activity: count, original: 8, {}) {
        XCTAssertEqual(fence.reviewedKeyActivity(original: 8), count == 9 ? 9 : nil)
      }
      XCTAssertNil(fence.reviewedKeyActivity(original: 8))
    }
  }

  private func reader(fallback: Bool = true, foreign: Int? = nil) -> AXTreeReader<Int> {
    let children = [0: [1], 1: [2, 3, 4, 5], 5: [6]]
    return AXTreeReader<Int>(
      root: 0, verify: { _ in .success },
      attribute: { node, name in
        switch name {
        case kAXWindowAttribute: return (.success, node == foreign ? 99 : 0)
        case kAXRoleAttribute: return (.success, node == 0 ? kAXWindowRole : kAXGroupRole)
        case kAXSubroleAttribute: return (.attributeUnsupported, nil)
        case kAXParentAttribute: return (.success, children.first { $0.value.contains(node) }?.key)
        case kAXChildrenAttribute:
          if node == 1 && fallback { return (.cannotComplete, nil) }
          return (.success, children[node] ?? [])
        default: return (.failure, nil)
        }
      },
      count: { n in (.success, children[n]?.count ?? 0) },
      range: { n, range in (.success, Array((children[n] ?? [])[range])) })
  }

  func testRecoverReadableFocusOutsidePrefix() throws {
    for fallback in [false, true] {
      let reader = reader(fallback: fallback)
      let sample = try reader.snapshot(depth: 12, limit: 4, focusPath: [1, 5, 6]) { n, _, _ in n }
      XCTAssertEqual(sample.controls, [0, 1, 5, 6], "fallback=\(fallback)")
      XCTAssertEqual(sample.limits, ["elements"])
      XCTAssertFalse(sample.complete)
      let foreign = try reader.snapshot(depth: 12, limit: 4, focusPath: [1, 7]) { n, _, _ in n }
      XCTAssertFalse(foreign.controls.contains(7))
    }
  }

  func testFocusSearchRequiresStableMembershipAndWindowAndPropagatesRevocation() throws {
    func sample(_ reader: AXTreeReader<Int>) throws -> AXSnapshot<Int> {
      try reader.snapshot(depth: 12, limit: 4, focusPath: [1, 5, 6]) { n, _, _ in n }
    }
    let other = try sample(reader(foreign: 5))
    XCTAssertEqual(other.controls, [0, 1])
    XCTAssertFalse(other.complete)

    var tree = reader()
    let read = tree.range
    tree.range = { node, indices in
      if indices.count > 1 { return (.cannotComplete, nil) }
      if indices.contains(2) { return (.failure, nil) }
      return read(node, indices)
    }
    let split = try sample(tree)
    XCTAssertEqual(split.controls, [0, 1, 5, 6])
    XCTAssertFalse(split.complete)

    var moved = false
    tree.range = { node, indices in
      if indices.contains(3) {
        if moved { return (.success, Array([2, 3, 5, 4][indices])) }
        moved = true
      }
      return read(node, indices)
    }
    let unstable = try sample(tree)
    XCTAssertEqual(unstable.controls, [0, 1])
    XCTAssertTrue(unstable.hasUnreadableElements)
    tree.range = { node, indices in
      indices.contains(3) ? (.apiDisabled, nil) : read(node, indices)
    }
    XCTAssertThrowsError(try sample(tree)) { XCTAssertTrue($0 is AXPermissionDenied) }
  }

  func testMissingFocusCannotDrainBudgetOrCreateAChild() throws {
    var tree = reader()
    tree.count = { _ in (.success, Int.max) }
    tree.range = { _, indices in (.success, indices.map { $0 + 2 }) }
    let sample = try tree.snapshot(
      depth: 12, limit: 4, budget: AXReadBudget(calls: 100), focusPath: [1, 9999, 6]
    ) { n, _, _ in n }
    XCTAssertEqual(sample.controls, [0, 1, 2])
    XCTAssertTrue(sample.hasUnreadableElements)
    XCTAssertEqual(sample.limits, ["elements"])
  }

  func testTrustedDesktopShouldNotAskAgainForVerifiedExpansion() throws {
    for role in [
      kAXRowRole, kAXGroupRole, kAXDisclosureTriangleRole, kAXCheckBoxRole, kAXRadioButtonRole,
    ] {
      for state in [false, true] where role != kAXRadioButtonRole || !state {
        let command = try XCTUnwrap(
          AXCommand.read(
            role: role, pressed: true, value: state,
            read: { _ in state }, writable: { _ in true }))
        if role == kAXRowRole || role == kAXGroupRole {
          XCTAssertEqual(command.name, state ? "collapse" : "expand")
        }
        XCTAssertEqual(command.mechanism == kAXPressAction,
          role != kAXRowRole && role != kAXGroupRole)
      }
    }
  }
}
