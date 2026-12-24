import AppKit
import XCTest

@testable import CUAFeatures

final class ParentAXTests: XCTestCase {
  func testKeyboardScopeRequiresOneCurrentFocusedWindowWithoutAnElementSelector() throws {
    let chord: Object = ["appHandle": "app", "key": "n", "modifiers": ["command"]]
    let app = try signedCall("pressKey", chord)
    let windows = ["other": 10, "target": 20]
    XCTAssertEqual(try app.keyboardTarget(focused: 20, windows: windows), "target")
    XCTAssertEqual(try Shortcut(params: app.params), .newDocument)
    XCTAssertThrowsError(try app.keyboardTarget(focused: nil, windows: windows))
    XCTAssertThrowsError(try app.keyboardTarget(focused: 30, windows: windows))
    XCTAssertThrowsError(try app.keyboardTarget(focused: 20, windows: ["a": 20, "b": 20]))
    let scoped = try signedCall("pressKey", chord.merging(["windowId": "target"]) { _, new in new })
    XCTAssertEqual(try scoped.keyboardTarget(focused: 20, windows: windows), "target")
    XCTAssertThrowsError(try scoped.keyboardTarget(focused: 10, windows: windows))
    let down = try signedCall("sendKeyEvent", ["appHandle": "app", "key": "shift", "direction": "down"])
    XCTAssertEqual(try down.keyboardTarget(focused: 20, windows: windows), "target")
    let up = try signedCall("sendKeyEvent", ["appHandle": "app", "key": "shift", "direction": "up"])
    XCTAssertThrowsError(try up.keyboardTarget(focused: 10, windows: windows))
  }

  func testSignedInvocationCannotReplaceAnExplicitActionWithAnotherDefault() throws {
    let target: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e"]
    let invoke = try signedCall("invoke", target)
    let pick = try XCTUnwrap(AXCommand.activation(role: kAXRadioButtonRole, action: kAXPickAction, value: false))
    let catalog = try AXActionCatalog(role: kAXRadioButtonRole, actions: [kAXPickAction], command: pick)
    let none = try AXActionCatalog(role: kAXRadioButtonRole, actions: [])
    XCTAssertNil(try invoke.activation(in: none, lease: "lab"))
    XCTAssertEqual(try invoke.activation(in: catalog, lease: "lab"), pick)
    let explicit = try signedCall("performAction", target.merging(["action": kAXPickAction]) { $1 })
    XCTAssertEqual(try explicit.activation(in: catalog, lease: "lab"), pick)
    XCTAssertThrowsError(try explicit.activation(in: catalog, lease: "other"))
    XCTAssertThrowsError(try explicit.activation(in: none, lease: "lab"))
    let press = try signedCall("performAction", target.merging(["action": kAXPressAction]) { $1 })
    XCTAssertThrowsError(try press.activation(in: catalog, lease: "lab"))
    let both = try AXActionCatalog(role: kAXRadioButtonRole, actions: [kAXPressAction, kAXPickAction], command: pick)
    XCTAssertThrowsError(try invoke.activation(in: both, lease: "lab"))
  }

  func testSignedExecutionChecksTheOriginalLeaseAndLiveSetBeforeOneCall() throws {
    let target: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e"]
    let params = target.merging(["action": "AXPress"]) { $1 }
    let actions = ["AXPress", "AXPick"]
    let call = try signedCall("performAction", params, lease: "lease", names: actions)
    let now = try AXActionCatalog(role: "AXCheckBox", actions: actions.reversed())
    XCTAssertEqual(try call.boundAction(lease: "lease", catalog: now).route, .known)
    XCTAssertThrowsError(try call.boundAction(lease: "other", catalog: now))
    let changed = try AXActionCatalog(role: "AXCheckBox", actions: actions + ["AXShowMenu"])
    let disabled = try AXActionCatalog(role: "AXCheckBox", actions: actions, enabled: false)
    let absent = try AXActionCatalog(role: "AXCheckBox", actions: ["AXPick"])
    for live in [changed, disabled, absent] {
      XCTAssertThrowsError(try call.boundAction(lease: "lease", catalog: live))
    }
    let wrong = try signedCall("performAction", params.merging(["argument": NSNull()]) { $1 },
      lease: "lease", names: actions)
    XCTAssertThrowsError(try wrong.boundAction(lease: "lease", catalog: now))
    let group = try AXActionCatalog(role: "AXGroup", actions: [], attributes: [kAXExpandedAttribute],
      writable: { _ in true })
    let setter = "AXGroup.AXExpanded.Set"
    let set = try signedCall("performAction", target.merging(["action": setter, "argument": true]) { $1 },
      names: [setter])
    XCTAssertEqual(try set.boundAction(lease: "lab", catalog: group).route,
      .attribute(role: "AXGroup", name: kAXExpandedAttribute))
  }

  func testSignedActionSchemaNeedsNoWindowOrListingAndCannotAuthorizeAnAction() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../test/action-schema.json")
    let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [[String: String]])
    var covered = Set<String>()
    for row in rows {
      let name = try XCTUnwrap(row["action"])
      let kind = try XCTUnwrap(row["kind"])
      covered.insert(kind)
      let read = { try signedCall("getActionSchema", ["action": name]).actionSchema() }
      if kind == "reject" {
        XCTAssertThrowsError(try read(), name)
        continue
      }
      let schema = try read()
      XCTAssertEqual(schema["type"] as? String, "object", name)
      XCTAssertEqual(schema["additionalProperties"] as? Bool, false, name)
      XCTAssertEqual(schema["required"] as? [String], kind == "none" ? [] : ["argument"], name)
      let argument = try schema.object("properties").object("argument")
      switch kind {
      case "none":
        XCTAssertEqual(argument.count, 1)
        XCTAssertTrue(try argument.object("not").isEmpty, name)
      case "point", "size", "range":
        let fields = kind == "point" ? ["x", "y"] : kind == "size" ? ["width", "height"] : ["location", "length"]
        XCTAssertEqual(argument["type"] as? String, "object", name)
        XCTAssertEqual(argument["required"] as? [String], fields, name)
        XCTAssertEqual(argument["additionalProperties"] as? Bool, false, name)
        for field in fields {
          let part = try argument.object("properties").object(field)
          // Dynamic layout actions inherit the dedicated methods' integer bounds.
          let lower = kind == "point" ? -65535 : kind == "size" ? 1 : 0
          let upper = kind == "range" ? 9_007_199_254_740_991 : 65535
          XCTAssertEqual(part["type"] as? String, "integer", name)
          XCTAssertEqual(part["minimum"] as? Int, lower, name)
          XCTAssertEqual(part["maximum"] as? Int, upper, name)
        }
      default: XCTAssertEqual(argument["type"] as? String, kind, name)
      }
      XCTAssertThrowsError(try signedCall("performAction", ["action": name]))
    }
    XCTAssertEqual(covered, ["none", "boolean", "string", "number", "size", "range", "point", "reject"])
    let action = try signedCall("performAction", [
      "appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e", "action": "AXPress",
    ])
    XCTAssertThrowsError(try action.actionSchema())
  }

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

  private func reader(
    fallback: Bool = true, foreign: Int? = nil,
    children: [Int: [Int]] = [0: [1], 1: [2, 3, 4, 5], 5: [6]],
    override: @escaping (Int, String) -> (AXError, Any?)? = { _, _ in nil }
  ) -> AXTreeReader<Int> {
    return AXTreeReader<Int>(
      root: 0, verify: { _ in .success },
      attribute: { node, name in
        if let answer = override(node, name) { return answer }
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
      let cut = try reader.project(depth: 12, limit: 4, budget: AXReadBudget(), focusPath: [1, 5, 6]) {
        _, _, position in position
      }
      XCTAssertNotNil(cut.controls[1])
      // Neither the substituted tail nor its descendant has a complete chain.
      XCTAssertNil(cut.controls[2])
      XCTAssertNil(cut.controls[3])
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
    let gap = try tree.project(depth: 3, limit: 7, budget: AXReadBudget(), focusPath: []) {
      row, _, position in (row.node, position)
    }
    XCTAssertTrue(gap.hasUnreadableElements)
    XCTAssertTrue(gap.controls.contains { $0.0 == 6 })
    XCTAssertTrue(gap.controls.allSatisfy { $0.0 == 1 || $0.1 == nil })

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

  func testCatalogRejectsSiblingReplayThatDisagreesWithDiscovery() throws {
    var tree = reader(fallback: false)
    let original = tree.range
    tree.range = { node, indices in
      // The target and its parent did not move. Two other rows traded places.
      if node == 1 { return (.success, Array([3, 2, 4, 5][indices])) }
      return original(node, indices)
    }
    let sample = try tree.project(depth: 3, limit: 7, budget: AXReadBudget(), focusPath: []) {
      row, _, position in (node: row.node, position: position)
    }
    XCTAssertEqual(sample.controls.map(\.node), Array(0...6))
    XCTAssertTrue(sample.hasUnreadableElements)
    XCTAssertFalse(sample.complete)
    XCTAssertEqual(sample.controls.compactMap { $0.position?.index }, [0])
    let duplicate = reader(fallback: false, children: [0: [1, 1, 2], 1: [3]])
    let ambiguous = try duplicate.project(depth: 2, limit: 4, budget: AXReadBudget(), focusPath: []) {
      _, _, position in position
    }
    XCTAssertTrue(ambiguous.hasUnreadableElements)
    XCTAssertTrue(ambiguous.controls.compactMap { $0 }.isEmpty)
  }

  func testPartialWindowKeepsOnlyIndependentlyProvenToolbarAndEditorTargets() throws {
    let roles = [0: kAXWindowRole, 1: kAXToolbarRole, 2: kAXGroupRole,
      3: kAXTextAreaRole, 4: kAXButtonRole, 5: kAXCheckBoxRole]
    var secure = false
    var tree = reader(fallback: false, children: [
      0: [1, 2, 3], 1: [4, 5], 2: Array(10...5010),
    ]) { node, name in
      if name == kAXRoleAttribute, let role = roles[node] { return (.success, role) }
      if name == kAXSubroleAttribute && node == 1 && secure { return (.success, kAXSecureTextFieldSubrole) }
      if name == kAXParentAttribute, node > 9 { return (.success, 2) }
      return nil
    }
    for (depth, limit) in [(2, 6), (4, 32), (3, 60), (50, 5000)] {
      let snapshot = try tree.project(depth: depth, limit: limit,
        budget: AXReadBudget(recoveryCalls: limit), focusPath: [3]) {
        row, depth, position in (row: row, depth: depth, position: position)
      }
      XCTAssertFalse(snapshot.complete)
      let button = try XCTUnwrap(snapshot.controls.first { $0.row.node == 4 })
      let field = try XCTUnwrap(snapshot.controls.first { $0.row.node == 3 })
      XCTAssertTrue(field.row.independentTarget(field.position, root: 0, depth: 1))
      // typeText has no elementId on the public protocol. Only the already
      // delivered, focused AX insertion point may use this partial path.
      let surface: Object = ["appHandle": "editor", "windowId": "doc", "text": "第一行"]
      let text = try signedCall("typeText", surface)
      let paste = try signedCall("paste", surface)
      XCTAssertTrue(text.targetsPartialElement("field", focused: true, axInsertion: true))
      XCTAssertFalse(text.targetsPartialElement("field", focused: false, axInsertion: true))
      XCTAssertFalse(text.targetsPartialElement("field", focused: true, axInsertion: false))
      XCTAssertFalse(paste.targetsPartialElement("field", focused: true, axInsertion: true))
      let buttonCall = try signedCall("invoke", [
        "appHandle": "editor", "windowId": "doc", "snapshotId": "page", "elementId": "create",
      ])
      XCTAssertTrue(buttonCall.targetsPartialElement("create", focused: false, axInsertion: false))
      XCTAssertFalse(buttonCall.targetsPartialElement("field", focused: true, axInsertion: true))
      XCTAssertFalse(button.row.independentTarget(nil, root: 0, depth: 2))
      XCTAssertFalse(button.row.independentTarget(button.position, root: 99, depth: 2))
      XCTAssertFalse(button.row.independentTarget(field.position, root: 0, depth: 2))
      var invalid = button.row
      invalid.childCountUnknown = true
      XCTAssertFalse(invalid.independentTarget(button.position, root: 0, depth: 2))
      invalid = button.row
      invalid.unreadableChildRanges = [0..<1]
      XCTAssertFalse(invalid.independentTarget(button.position, root: 0, depth: 2))
      invalid = button.row
      invalid.originalIndex = 1
      XCTAssertFalse(invalid.independentTarget(button.position, root: 0, depth: 2))
      let click: Object = ["appHandle": "editor", "windowId": "doc", "snapshotId": "page", "elementId": "create"]
      XCTAssertTrue(try signedCall("click", click).targetsPartialElement("create", focused: false, axInsertion: false))
      for extra: Object in [["holdMs": 0], ["mouseButton": "right"], ["clickCount": 2], ["modifiers": ["shift"]]] {
        let gesture = try signedCall("click", click.merging(extra) { $1 })
        XCTAssertFalse(gesture.targetsPartialElement("create", focused: false, axInsertion: false))
      }
      let range = tree.range
      var dispatched = 0
      func send() throws {
        guard button.row.independentTarget(button.position, root: 0, depth: button.depth),
          let position = button.position,
          NewDocument.matches(role: button.row.role, label: "New Document") else { throw Refusal.stale }
        try tree.checkTarget(button.row, position: position, depth: button.depth,
          in: snapshot.controls.lazy.map { Optional($0.row) }, budget: AXReadBudget(recoveryCalls: limit))
        dispatched += 1
      }
      try send()
      for children in [[5, 4], [7, 5], [4, 4]] {
        tree.range = { parent, indices in
          parent == 1 ? (.success, Array(children[indices])) : range(parent, indices)
        }
        XCTAssertThrowsError(try send())
      }
      tree.range = range
      secure = true
      XCTAssertThrowsError(try send())
      secure = false
      XCTAssertEqual(dispatched, 1)
    }
  }

  func testPathRejectsGapsOnTheReceiverOrAncestorsButIgnoresUnrelatedRows() throws {
    typealias Row = TreeIdentity<Int>
    let original = [
      Row(node: 0, role: kAXWindowRole, parent: nil),
      Row(node: 1, role: kAXToolbarRole, parent: 0),
      Row(node: 2, role: kAXButtonRole, parent: 1),
      Row(node: 3, role: kAXListRole, parent: 0, unreadableChildRanges: [349..<350]),
    ]
    func check(_ rows: [Row]) throws {
      try Row.checkPath(2, in: rows) { $0 }
    }
    try check(original)
    for index in 0...2 {
      var rows = original
      rows[index].childCountUnknown = true
      XCTAssertThrowsError(try check(rows))
      rows = original
      rows[index].unreadableChildRanges = [0..<1]
      XCTAssertThrowsError(try check(rows))
      rows = original
      rows.remove(at: index)
      XCTAssertThrowsError(try check(rows))
    }
    for role in [kAXSheetRole, kAXWindowRole] {
      var rows = original
      rows[1] = Row(node: 1, role: role, parent: 0)
      XCTAssertThrowsError(try check(rows))
    }
    XCTAssertThrowsError(try check(original + [original[1]]))
  }

  func testRecoveredToolbarKeepsItsOriginalOrderWhenTheWholeRangeStillFails() throws {
    let toolbar = Array(4...9)
    let reordered = Array(toolbar.reversed())
    let children = [0: [1, 2, 3], 1: toolbar, 2: Array(10...5010)]
    let roles = [1: kAXToolbarRole, 2: kAXListRole, 3: kAXTextAreaRole, 4: kAXButtonRole]
    var tree = reader(children: children) { node, name in
      if name == kAXRoleAttribute, let role = roles[node] { return (.success, role) }
      if name == kAXSelectedChildrenAttribute { return (.success, [Int]()) }
      if name == kAXParentAttribute, node >= 10 { return (.success, 2) }
      if name == kAXModalAttribute { return (.success, false) }
      return nil
    }
    let range = tree.range
    var changed = false
    var failure: AXError?
    var failedRanges = Set<Range<Int>>()
    var replaying = false
    tree.range = { node, indices in
      if node == 1, let failure {
        if failure == .success { return (.success, [4]) }
        if indices.count == 1 { return (failure, nil) }
      }
      if node == 1 && indices.count > 1 {
        guard failedRanges.insert(indices).inserted else { return (.invalidUIElement, nil) }
        return (.cannotComplete, nil)
      }
      if node == 1 && changed && replaying { return (.success, Array(reordered[indices])) }
      if node == 1 && indices.upperBound == toolbar.count { replaying = true }
      return range(node, indices)
    }
    for (depth, limit) in [(4, 32), (3, 60)] {
      failedRanges.removeAll()
      let sample = try tree.project(depth: depth, limit: limit, budget: AXReadBudget(recoveryCalls: limit),
        focusPath: [3]) { row, depth, position in (row: row, depth: depth, position: position) }
      XCTAssertFalse(sample.complete)
      let button = try XCTUnwrap(sample.controls.first { $0.row.node == 4 })
      let path = try XCTUnwrap(button.position)
      XCTAssertTrue(button.row.independentTarget(path, root: 0, depth: button.depth))
      func validate(_ budget: AXReadBudget) throws {
        failedRanges.removeAll()
        replaying = false
        try tree.checkTarget(button.row, position: path, depth: button.depth,
          in: sample.controls.lazy.map { Optional($0.row) }, budget: budget)
      }
      let budget = AXReadBudget(recoveryCalls: limit)
      XCTAssertNoThrow(try validate(budget))
      // apply verifies at the dispatch fence and again immediately before
      // the selected AX mechanism. Both checks share the original budget.
      XCTAssertNoThrow(try validate(budget))
      XCTAssertLessThan(budget.recoveryCalls, limit)
      changed = true
      XCTAssertThrowsError(try validate(AXReadBudget(recoveryCalls: limit)))
      changed = false
      XCTAssertThrowsError(try validate(AXReadBudget(recoveryCalls: 0)))
      failure = .success // A short successful range may not be repaired.
      XCTAssertThrowsError(try validate(AXReadBudget(recoveryCalls: limit)))
      failure = .apiDisabled
      XCTAssertThrowsError(try validate(AXReadBudget(recoveryCalls: limit))) {
        XCTAssertTrue($0 is AXPermissionDenied)
      }
      failure = .cannotComplete
      XCTAssertThrowsError(try validate(AXReadBudget(recoveryCalls: limit)))
      failure = nil
      weak var observed: AXReadBudget?
      let cancel = AXReadBudget(recoveryCalls: limit, check: {
        if observed?.inRecovery == true { throw CancellationError() }
      })
      observed = cancel
      XCTAssertThrowsError(try validate(cancel)) { XCTAssertTrue($0 is CancellationError) }
    }
  }

  func testLocalActionRequiresTheOriginalWindowAndExplicitNonmodalEvidence() throws {
    var modal: (AXError, Any?) = (.success, false)
    let tree = reader { node, name in
      node == 0 && name == kAXModalAttribute ? modal : nil
    }
    func check(_ roots: [Int] = [0], listed: Bool = true, menu: Int? = nil) throws {
      let scope = AXReadScope(roots: roots, listed: listed, menu: menu, receiver: nil)
      try tree.checkModalScope(scope, budget: AXReadBudget())
    }
    try check()
    XCTAssertThrowsError(try check([0, 8]))
    XCTAssertThrowsError(try check([9]))
    XCTAssertThrowsError(try check(listed: false))
    XCTAssertThrowsError(try check(menu: 5))
    for reply: (AXError, Any?) in [
      (.success, true), (.success, 0), (.success, "false"), (.noValue, nil), (.failure, nil),
    ] {
      modal = reply
      XCTAssertThrowsError(try check())
    }
    modal = (.apiDisabled, nil)
    XCTAssertThrowsError(try check()) { XCTAssertTrue($0 is AXPermissionDenied) }
  }

  func testSnapshotPositionsFitLinearBudgetAndReplayAcrossPages() throws {
    let width = 99_999
    let nodes = Array(1...width)
    var tree = reader(fallback: false, children: [0: nodes]) { node, name in
      if name == kAXParentAttribute { return (.success, 0) }
      if name == kAXRoleAttribute && node > 0 { return (.success, kAXRowRole) }
      if name == kAXIdentifierAttribute { return (.success, String(node)) }
      return nil
    }
    let budget = AXReadBudget(calls: 10 * width, deadline: .now + .seconds(20))
    let snapshot = try tree.project(depth: 50, limit: width + 1, budget: budget, focusPath: [width]) {
      _, _, position in position
    }
    XCTAssertTrue(snapshot.complete)
    XCTAssertEqual(snapshot.controls.count, width + 1)
    XCTAssertTrue(snapshot.controls.dropFirst().enumerated().allSatisfy { offset, position in
      position?.index == offset && position?.matches(offset + 1, root: 0, depth: 1) == true
    })
    let tail = try XCTUnwrap(snapshot.controls.last ?? nil)
    func check() throws {
      try tree.revalidate(tail, node: width, role: kAXRowRole, depth: 1, budget: AXReadBudget())
    }
    try check()
    var changed = nodes
    changed.swapAt(0, 256)
    tree.range = { _, indices in (.success, Array(changed[indices])) }
    XCTAssertThrowsError(try check())
    changed[0] = width
    XCTAssertThrowsError(try check())
    tree.range = { _, indices in
      indices.contains(256) ? (.cannotComplete, nil) : (.success, Array(nodes[indices]))
    }
    XCTAssertThrowsError(try check())
    tree.range = { _, _ in (.apiDisabled, nil) }
    XCTAssertThrowsError(try check()) { XCTAssertTrue($0 is AXPermissionDenied) }
  }

  func testLivePositionChecksEveryAncestorAgainstTheOriginalWindow() throws {
    let depth = 512
    let children = Dictionary(uniqueKeysWithValues: (0..<depth).map { ($0, [$0 + 1]) })
    var change: (String, AXError, Any?)?
    var tree = reader(fallback: false, children: children) { node, name in
      if node == 1, let change, change.0 == name { return (change.1, change.2) }
      if name == kAXParentAttribute { return (.success, node - 1) }
      return nil
    }
    // Attribute-only providers must also replay the complete child list.
    tree.count = { _ in (.attributeUnsupported, nil) }
    let snapshot = try tree.project(depth: depth, limit: depth + 1,
      budget: AXReadBudget(calls: 12 * (depth + 1)), focusPath: []) { _, _, position in position }
    XCTAssertTrue(snapshot.complete)
    let leaf = try XCTUnwrap(snapshot.controls.last ?? nil)
    func check() throws {
      try tree.revalidate(leaf, node: depth, role: kAXGroupRole, depth: depth, budget: AXReadBudget())
    }
    try check()
    for invalid: (String, AXError, Any?) in [
      (kAXRoleAttribute, .success, kAXButtonRole), (kAXWindowAttribute, .success, 99),
      (kAXSubroleAttribute, .success, kAXSecureTextFieldSubrole),
      (kAXSubroleAttribute, .failure, nil), (kAXParentAttribute, .success, 2),
      (kAXChildrenAttribute, .success, [2, 2]),
    ] {
      change = invalid
      XCTAssertThrowsError(try check(), invalid.0)
    }
    change = nil
    try check()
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
