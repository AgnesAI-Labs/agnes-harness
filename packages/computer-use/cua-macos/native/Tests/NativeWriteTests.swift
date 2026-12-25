import AppKit
import XCTest

@testable import CUAFeatures

final class NativeWriteTests: XCTestCase {
  func testCommandReceiptDoesNotWaitForOrInferANewEditor() throws {
    var calls = 0
    try NewDocument.press { calls += 1; return .success }
    XCTAssertEqual(calls, 1)
    for status: AXError in [.failure, .cannotComplete, .invalidUIElement] {
      XCTAssertThrowsError(try NewDocument.press { calls += 1; return status }) {
        XCTAssertEqual($0 as? Refusal, .unconfirmed)
      }
    }
    XCTAssertEqual(calls, 4)
  }

  func testFollowUpEditRequiresIndependentDocumentEvidence() throws {
    let prior = [1, 2]
    XCTAssertTrue(DocumentRows.provesInsertion(prior, [3, 1, 2], selected: [3]))
    XCTAssertFalse(DocumentRows.provesInsertion([], [3], selected: [3]))
    XCTAssertFalse(DocumentRows.provesInsertion(prior, [3, 2, 1], selected: [3]))
    XCTAssertFalse(DocumentRows.provesInsertion(prior, [1, 2], selected: [2]))
    XCTAssertFalse(DocumentRows.provesInsertion(prior, [3, 1, 2], selected: [2]))
    XCTAssertFalse(DocumentRows.provesInsertion(prior, [3, 1, 2], selected: [3, 1]))
    XCTAssertFalse(DocumentRows.provesInsertion(prior, [3, 1, 2, 4], selected: [3]))
    XCTAssertFalse(DocumentRows.provesInsertion(prior, [3, 1, 4], selected: [3]))
    XCTAssertFalse(DocumentRows.provesInsertion(prior, [3, 1, 1], selected: [3]))
    XCTAssertTrue(
      DocumentRows.provesInsertion(prior, [4, 3, 1, 2], selected: [3]) { $0 == 4 && $1 == 3 })
    XCTAssertFalse(
      DocumentRows.provesInsertion(prior, [4, 3, 1, 2], selected: [3]) { _, _ in false })
    XCTAssertFalse(
      DocumentRows.provesInsertion(prior, [4, 1, 3, 2], selected: [3]) { _, _ in true })
    XCTAssertFalse(
      DocumentRows.provesInsertion(prior, [1, 3, 4, 2], selected: [3]) { _, _ in true })
    XCTAssertFalse(
      DocumentRows.provesInsertion(prior, [4, 3, 1, 2, 5], selected: [3]) { _, _ in true })
    // An editor newly visible in a partial snapshot does not prove a new document.
    XCTAssertFalse(NewDocument.changed(newWindow: false, before: nil, after: nil))
    XCTAssertFalse(NewDocument.changed(newWindow: false, before: "same", after: "same"))
    XCTAssertFalse(NewDocument.changed(newWindow: false, before: nil, after: "other"))
    XCTAssertTrue(NewDocument.changed(newWindow: false, before: "first", after: "second"))
    XCTAssertTrue(NewDocument.changed(newWindow: true, before: nil, after: nil))
    // Another view of the original document is not a new document.
    XCTAssertFalse(NewDocument.changed(newWindow: true, before: "draft", after: "draft"))
    XCTAssertFalse(NewDocument.changed(newWindow: false, before: "draft", after: " "))
    XCTAssertFalse(NewDocument.unambiguous(newWindow: true, additions: 2))
    XCTAssertFalse(NewDocument.unambiguous(newWindow: false, additions: 1))
    XCTAssertTrue(NewDocument.unambiguous(newWindow: true, additions: 1))
    for role in [kAXButtonRole, kAXMenuItemRole] {
      for name in ["New Note", "新建备忘录", "New Document", "新建文稿"] {
        XCTAssertTrue(NewDocument.matches(role: role, label: name))
      }
      for name in ["", "New Message", "New Note\nSend", "发送", "删除", "OK", "New Note and Share"] {
        XCTAssertFalse(NewDocument.matches(role: role, label: name))
      }
    }
    XCTAssertFalse(NewDocument.matches(role: "AXLink", label: "New Note"))
    XCTAssertFalse(NewDocument.matches(role: kAXMenuItemRole, label: "New"))
    XCTAssertTrue(
      NewDocument.matches(role: kAXMenuItemRole, label: "New", identifier: "newDocument:"))
    XCTAssertFalse(
      NewDocument.matches(role: kAXMenuItemRole, label: "New", identifier: "newMessage:"))
    XCTAssertFalse(
      NewDocument.matches(role: kAXMenuItemRole, label: "Send", identifier: "newDocument:"))
    let request: Object = ["appHandle": "a", "key": "n", "modifiers": ["command"]]
    XCTAssertEqual(try Shortcut(params: request), .newDocument)
    for patch: Object in [
      ["key": "Return"], ["key": "v"], ["modifiers": ["command", "shift"]],
      ["modifiers": []], ["interaction": "system_input"], ["point": [0, 0]],
    ] {
      XCTAssertNotEqual(try? Shortcut(params: request.merging(patch) { _, v in v }), .newDocument)
    }
  }

  func testMenuRequiresTheExactInternalFocusEvenWhenTheRootComesFirst() throws {
    let roles = [1: kAXWindowRole, 2: kAXTextAreaRole, 3: kAXListRole]
    let children = [1: [2, 3], 3: Array(4...100)]
    let tree = AXTreeReader<Int>(root: 1, verify: { _ in .success }, attribute: { node, name in
      switch name {
      case kAXRoleAttribute: return (.success, roles[node] ?? kAXGroupRole)
      case kAXWindowAttribute: return (.success, 1)
      case kAXParentAttribute: return (.success, node > 3 ? 3 : 1)
      case kAXChildrenAttribute: return (.success, children[node] ?? [])
      default: return (.attributeUnsupported, nil)
      }
    }, count: { (.success, children[$0]?.count ?? 0) },
      range: { (.success, Array((children[$0] ?? [])[$1])) })
    let sample = try tree.project(depth: 3, limit: 60, budget: AXReadBudget(), focusPath: [2]) {
      row, _, position in (row: row, path: position)
    }
    XCTAssertFalse(sample.complete)
    let field = try XCTUnwrap(sample.controls.first { $0.row.node == 2 })
    let position = try XCTUnwrap(field.path)
    try tree.revalidate(position, node: 2, role: kAXTextAreaRole, depth: 1, budget: AXReadBudget())
    func anchor(_ nodes: [Int], _ focus: Int?, complete: Bool = false,
      path: AXPosition<Int>? = nil) throws -> Int {
      try NewDocument.menuAnchor(nodes, focus: focus, complete: complete) { index in
        nodes[index] == field.row.node && field.row.independentTarget(path, root: 1, depth: 1)
      }
    }
    XCTAssertEqual(try anchor(sample.controls.map(\.row.node), 2, complete: sample.complete, path: position), 1)
    XCTAssertEqual(try anchor([1, 2], 2, complete: true), 1)
    XCTAssertThrowsError(try anchor([1, 2], 2))
    XCTAssertThrowsError(try anchor([1, 2], 2, path: .init(siblings: position.siblings, index: 1)))
    XCTAssertThrowsError(try anchor([1, 2], 3, complete: true))
    XCTAssertThrowsError(try anchor([1, 2], nil, complete: true))
    XCTAssertThrowsError(try anchor([1, 2, 2], 2, path: position))
  }

  func testDocumentCreationComparesEverySourceAndPreservesOtherDocuments() throws {
    func sample(_ children: [Int], _ windows: [Int], _ focus: Int?,
      _ documents: [Int: String] = [1: "draft", 2: "peer"]) throws -> DocumentWindows<Int> {
      try DocumentWindows(AXRootSources(appChildren: children, windows: windows, focused: focus),
        ownedRole: { id in
          switch id {
          case 0: return kAXMenuBarRole
          case -1: return nil
          case -2: return kAXSheetRole
          case -3: throw Refusal.unavailable
          default: return kAXWindowRole
          }
        }, document: { documents[$0] })
    }
    let before = try sample([0, 1, 2], [1], 1)
    let created = try sample([0, 2, 1, 3], [], 3)
    XCTAssertEqual(before, try sample([2, 1], [1, 2], 1))
    // A byte change in a document identifier invalidates a pinned snapshot,
    // even when Swift considers the two spellings canonically equivalent.
    let pinned = try sample([1, 2], [1], 1, [1: "é"])
    XCTAssertNotEqual(pinned, try sample([2], [1], 1, [1: "e\u{301}"]))
    XCTAssertTrue(before.confirms(created, insertedRow: false))
    XCTAssertFalse(before.confirms(created, insertedRow: true))
    XCTAssertTrue(before.confirms(try sample([1, 2], [1, 2, 3], 3), insertedRow: false))
    for other in [
      try sample([1, 2], [1, 2], 2), // Previously omitted from AXWindows.
      try sample([1, 2, 4], [1, 3], 3), try sample([1, 3], [1, 3], 3),
      try sample([1, 2], [1, 3], 1), try sample([1, 2], [1], 1),
      try sample([1, 2], [1, 3], 3, [1: "changed", 2: "peer"]),
      try sample([1, 2], [1, 3], 3, [1: "draft", 2: "peer", 3: "peer"]),
      try sample([1, 2], [1], 1, [1: "new", 2: "also changed"]),
    ] {
      XCTAssertFalse(before.confirms(other, insertedRow: false))
    }
    let switched = try sample([1, 2], [1], 1, [1: "new", 2: "peer"])
    XCTAssertTrue(before.confirms(switched, insertedRow: false))
    XCTAssertFalse(before.confirms(before, insertedRow: true))
    let unnamed = try sample([1], [], 1, [:])
    XCTAssertTrue(unnamed.confirms(unnamed, insertedRow: true))
    XCTAssertFalse(unnamed.confirms(unnamed, insertedRow: false))
    XCTAssertThrowsError(try sample([1], [], 3)) // Focus alone cannot prove membership.
    XCTAssertThrowsError(try sample([1], [1, 1], 1))
    XCTAssertThrowsError(try sample([1], [1], nil))
    XCTAssertThrowsError(try sample([1], [1], 1, [1: " "]))
    XCTAssertThrowsError(try sample([1], [0, 1], 1))
    XCTAssertThrowsError(try sample(Array(1...129), [1], 1))
    for invalid in [-1, -2, -3] {
      XCTAssertThrowsError(try sample([1, invalid], [1], 1))
      XCTAssertThrowsError(try sample([1], [1, invalid], 1))
    }
  }

  func testTextContextRejectsFocusSelectionAndDocumentDrift() throws {
    // Opaque identities only. No AX reads, applications or permissions needed.
    let a = AXUIElementCreateApplication(getpid())
    let b = AXUIElementCreateApplication(pid_t.max)
    func snapshot(
      window: AXUIElement = a, focus: AXUIElement = b, document: String = "é",
      offset: Int = 2, length: Int = 0, purpose: String? = "typeText"
    ) -> TextContext {
      TextContext(
        window: window, focus: focus, document: Array(document.utf16),
        selection: NSRange(location: offset, length: length), purpose: purpose)
    }
    let captured = snapshot()
    try captured.check(snapshot())
    XCTAssertEqual(captured.caret, 2)
    XCTAssertNil(snapshot(length: 1).caret)
    for changed: TextContext? in [
      nil, snapshot(window: b), snapshot(focus: a), snapshot(document: "e\u{301}"),
      snapshot(length: 1), snapshot(offset: 0), snapshot(purpose: nil),
    ] {
      XCTAssertThrowsError(try captured.check(changed))
    }
  }

  func testTextWritesPreserveDraftsAndRequireLiteralUTF16Readback() throws {
    let poem = "月光\n落在河上"
    for role in [kAXTextAreaRole, kAXTextFieldRole] {
      XCTAssertTrue(TextWrite.allowed(role: role, subrole: nil, value: "", action: "setValue"))
      XCTAssertFalse(TextWrite.allowed(role: role, subrole: nil, value: " ", action: "setValue"))
      XCTAssertFalse(
        TextWrite.allowed(
          role: role, subrole: kAXSecureTextFieldSubrole,
          value: "", action: "typeText"))
    }
    XCTAssertFalse(
      TextWrite.allowed(
        role: kAXTextFieldRole, subrole: kAXSearchFieldSubrole,
        value: "", action: "setValue"))
    XCTAssertFalse(
      TextWrite.allowed(role: kAXTextFieldRole, subrole: nil, value: "draft", action: "typeText"))
    // Keep existing single-line drafts out of scope. Only an AX text area
    // with a verified collapsed selection can accept an insertion into a draft.
    XCTAssertTrue(
      TextWrite.allowed(role: kAXTextAreaRole, subrole: nil, value: "draft", action: "typeText"))
    XCTAssertFalse(
      TextWrite.allowed(role: kAXTextAreaRole, subrole: nil, value: "draft", action: "setValue"))
    try TextWrite.validate(poem, multiline: true)
    let insertion = "月光👩🏽‍💻"
    XCTAssertEqual(try TextWrite.inserting(insertion, into: "🥑!", at: 2), "🥑" + insertion + "!")
    for lineBreak in ["\n", "\r", "\u{2028}", "\u{2029}", "\t"] {
      XCTAssertThrowsError(try TextWrite.inserting("a" + lineBreak + "b", into: "🥑!", at: 2))
      XCTAssertThrowsError(try TextWrite.validate(lineBreak, multiline: false))
    }
    XCTAssertThrowsError(try TextWrite.inserting(insertion, into: "🥑!", at: 1))
    XCTAssertThrowsError(try TextWrite.inserting(insertion, into: "👩🏽‍💻", at: 2))
    XCTAssertThrowsError(try TextWrite.inserting(insertion, into: "", at: Int.max))
    for raw in [
      CFRange(location: -1, length: 0), CFRange(location: 0, length: -1),
      CFRange(location: 2, length: Int.max), CFRange(location: 2, length: 1),
    ] {
      XCTAssertThrowsError(try TextWrite.range(raw, in: "🥑e\u{301}"))
    }
    XCTAssertEqual(
      try TextWrite.range(CFRange(location: 2, length: 2), in: "🥑e\u{301}"),
      NSRange(location: 2, length: 2))
    XCTAssertTrue(TextWrite.emptyEvidence(.noValue, count: 0, caret: 0))
    for status: AXError in [.success, .cannotComplete, .attributeUnsupported, .apiDisabled] {
      XCTAssertFalse(TextWrite.emptyEvidence(status, count: 0, caret: 0))
    }
    XCTAssertFalse(TextWrite.emptyEvidence(.noValue, count: nil, caret: 0))
    XCTAssertFalse(TextWrite.emptyEvidence(.noValue, count: 1, caret: 0))
    XCTAssertFalse(TextWrite.emptyEvidence(.noValue, count: 0, caret: nil))
    XCTAssertFalse(TextWrite.emptyEvidence(.noValue, count: 0, caret: 1))
    XCTAssertTrue(TextWrite.matches(poem, poem))
    XCTAssertFalse(TextWrite.matches("é", "e\u{301}"))
    XCTAssertFalse(TextWrite.matches(poem, "月光"))
    try TextWrite.validate("👩🏽‍🔬\n世界")
    try TextWrite.validate(String(repeating: "🥑", count: 1024))
    for text in ["", "a\rb", "a\tb", "a\0b", String(repeating: "🥑", count: 1025)] {
      XCTAssertThrowsError(try TextWrite.validate(text))
    }
  }

  func testScrollRequiresBoundRelativePointSingleAxisAndDirectionalReadback() throws {
    let request: Object = [
      "appHandle": "a", "windowId": "w", "snapshotId": "o", "relative": true,
      "x": 500, "y": 250, "deltaLinesX": 0, "deltaLinesY": -3,
    ]
    let scroll = try ScrollRequest(request)
    XCTAssertEqual(
      scroll.point(in: CGRect(x: -100, y: 10, width: 200, height: 80)),
      CGPoint(x: 0, y: 30))
    XCTAssertEqual(try scroll.destination(from: 0.4, increment: 0.1), 0.7, accuracy: 0.00001)
    XCTAssertThrowsError(try scroll.destination(from: 1, increment: 0.1))
    XCTAssertThrowsError(try scroll.destination(from: 0.1, increment: .nan))
    XCTAssertTrue(ScrollTarget.confirmed(from: 0.4, to: 0.7, actual: 0.7))
    XCTAssertFalse(ScrollTarget.confirmed(from: 0.4, to: 0.7, actual: 0.4))
    XCTAssertFalse(ScrollTarget.confirmed(from: 0.4, to: 0.7, actual: 0.2))
    XCTAssertFalse(ScrollTarget.confirmed(from: 0.4, to: 0.7, actual: 0.8))
    let horizontal = try ScrollRequest(
      request.merging(["deltaLinesY": 0, "deltaLinesX": 2]) { _, v in v })
    XCTAssertEqual(try horizontal.destination(from: 0.4, increment: 0.1), 0.2, accuracy: 0.00001)
    for patch: Object in [
      ["deltaLinesX": 1], ["deltaLinesY": 0], ["deltaLinesY": -11], ["deltaLinesY": true],
      ["deltaLinesY": 1.5], ["point": [1000, 1]], ["point": [true, 0]], ["space": "pixel"],
      ["interaction": "focus"], ["element": "e"],
    ] {
      XCTAssertThrowsError(try ScrollRequest(request.merging(patch) { _, v in v }))
    }
  }
}

extension NativeWriteTests {
  func testClosedCommandsNeverAcceptArbitraryPressOrSubmittedButton() throws {
    func command(_ role: String, _ state: Any?, press: Bool = true, writable: Bool = true)
      -> AXCommand?
    {
      AXCommand.read(
        role: role, pressed: press, value: state, read: { _ in state }, writable: { _ in writable })
    }
    for role in [kAXButtonRole, kAXMenuItemRole, "AXLink", kAXTextAreaRole] {
      XCTAssertNil(command(role, true))
    }
    XCTAssertNil(command(kAXRadioButtonRole, true))
    XCTAssertEqual(command(kAXRadioButtonRole, false)?.name, "AXPress")
    XCTAssertNil(command(kAXRadioButtonRole, false, press: false))
    let pick = AXCommand(mechanism: kAXPickAction, attribute: kAXValueAttribute, before: false)
    XCTAssertEqual(pick.name, "AXPick")
    XCTAssertEqual(AXCommand.activation(role: kAXRadioButtonRole, action: kAXPickAction, value: 0), pick)
    for value: Any? in [true, 2, "0", NSNull(), nil] {
      XCTAssertNil(AXCommand.activation(role: kAXRadioButtonRole, action: kAXPickAction, value: value))
    }
    for role in [kAXButtonRole, kAXMenuItemRole, kAXCheckBoxRole, kAXDisclosureTriangleRole, kAXRowRole] {
      XCTAssertNil(AXCommand.activation(role: role, action: kAXPickAction, value: false))
    }
    XCTAssertNil(AXCommand.activation(role: kAXRadioButtonRole, action: "AXConfirm", value: false))
    XCTAssertNil(command(kAXCheckBoxRole, 2))
    XCTAssertNil(command(kAXCheckBoxRole, false, press: false))
    XCTAssertEqual(command(kAXCheckBoxRole, 0)?.name, "AXPress")
    XCTAssertEqual(command(kAXDisclosureTriangleRole, 1)?.name, "collapse")
    XCTAssertNil(command(kAXGroupRole, false, writable: false))
    XCTAssertEqual(command(kAXRowRole, false)?.mechanism, kAXDisclosingAttribute)
    XCTAssertEqual(command(kAXRowRole, false)?.name, "expand")
    XCTAssertEqual(command(kAXGroupRole, true)?.name, "collapse")
  }

  func testDefaultCommandsSendOnceAndRequireTheExpectedReadback() throws {
    let press = try XCTUnwrap(AXCommand.activation(role: kAXCheckBoxRole, action: kAXPressAction, value: 1))
    let pick = try XCTUnwrap(AXCommand.activation(role: kAXRadioButtonRole, action: kAXPickAction, value: 0))
    var effects = [String]()
    func run(_ command: AXCommand, observed: Any?, fail: Bool = false) throws -> Bool {
      effects = []
      func send(_ name: String) throws {
        effects.append(name)
        if fail { throw Refusal.unconfirmed }
      }
      return try command.execute(press: { try send("AXPress") }, pick: { try send("AXPick") },
        write: { try send("\($0)=\($1)") },
        readBack: {
          effects.append("read \($0)")
          return observed
        })
    }
    for command in [press, pick] {
      XCTAssertTrue(try run(command, observed: !command.before))
      XCTAssertEqual(effects, [command.mechanism, "read AXValue"])
      for invalid: Any? in [command.before, nil, 2, "1"] {
        XCTAssertFalse(try run(command, observed: invalid))
        XCTAssertEqual(effects, [command.mechanism, "read AXValue"])
      }
      XCTAssertThrowsError(try run(command, observed: !command.before, fail: true))
      XCTAssertEqual(effects, [command.mechanism])
    }
    let group = try XCTUnwrap(AXCommand.read(role: kAXGroupRole, pressed: false, value: nil,
      read: { _ in false }, writable: { _ in true }))
    XCTAssertTrue(try run(group, observed: true))
    XCTAssertEqual(effects, ["AXExpanded=true", "read AXExpanded"])
    let unknown = AXCommand(mechanism: "AXShowMenu", attribute: kAXValueAttribute, before: false)
    XCTAssertThrowsError(try run(unknown, observed: true))
    XCTAssertTrue(effects.isEmpty)
  }

  func testClosedSettersCheckTypeRangeOrderingAndOptionIdentity() throws {
    func read(_ role: String, _ value: Any, _ options: Any? = nil) -> AXSetting? {
      AXSetting.read(role: role, value: value, allowed: options, min: -1, max: 3)
    }
    XCTAssertNil(read(kAXButtonRole, 0))
    XCTAssertNil(read(kAXSliderRole, true))
    XCTAssertNil(read(kAXSliderRole, 4))
    XCTAssertNil(read(kAXSliderRole, 0, ["arbitrary"]))
    let toggle = try XCTUnwrap(read(kAXCheckBoxRole, 0))
    XCTAssertThrowsError(try toggle.resolve(["value": 1]))
    XCTAssertThrowsError(try toggle.resolve(["value": false]))
    XCTAssertEqual(try toggle.resolve(["value": true]) as? Bool, true)
    let slider = try XCTUnwrap(read(kAXSliderRole, 0))
    XCTAssertEqual(try slider.resolve(["value": 1.25]) as? Double, 1.25)
    for value: Any in [false, 3.1, Double.infinity, "1"] {
      XCTAssertThrowsError(try slider.resolve(["value": value]))
    }
    XCTAssertNil(read(kAXPopUpButtonRole, "x", ["x", "x"]))
    let choices = try XCTUnwrap(read(kAXPopUpButtonRole, "x", ["x", "y"]))
    XCTAssertNotEqual(choices, read(kAXPopUpButtonRole, "x", ["y", "x"]))
    XCTAssertThrowsError(try choices.resolve(["optionRef": "old"]))
    XCTAssertEqual(try choices.resolve(["value": "y"]) as? String, "y")
  }
}
