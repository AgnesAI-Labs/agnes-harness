import AppKit
import CryptoKit
import XCTest

@testable import CUAFeatures

final class EditLabTests: XCTestCase {
  func testWriteMultiline() throws {
    let poem = "山中月\n水上舟\n风吹竹\n夜未央👩🏽‍💻e\u{301}"
    let draft = "🥑已有文稿"
    for (action, caret) in [("typeText", 2), ("setValue", 0)] {
      XCTAssertNoThrow(try TextWrite.validateContent(poem, action: action,
        role: kAXTextAreaRole, caret: caret))
      XCTAssertThrowsError(try TextWrite.validateContent(poem, action: action,
        role: kAXTextAreaRole, caret: nil))
      XCTAssertThrowsError(try TextWrite.validateContent(poem, action: action,
        role: kAXTextFieldRole, caret: caret))
    }
    let result = try TextWrite.inserting(poem, into: draft, at: 2, multiline: true)
    XCTAssertTrue(TextWrite.matches(result, "🥑" + poem + "已有文稿"))
    XCTAssertEqual(try TextWrite.inserting(poem, into: "", at: 0, multiline: true), poem)
    XCTAssertThrowsError(try TextWrite.inserting(poem, into: draft, at: 1, multiline: true))
    XCTAssertThrowsError(try TextWrite.inserting(poem, into: "", at: 0, multiline: false))
    XCTAssertThrowsError(try TextWrite.inserting("\u{301}", into: "e", at: 1, multiline: true))
    let limit = String(repeating: "月", count: 1365) + "\n"
    XCTAssertNoThrow(try TextWrite.validate(limit))
    XCTAssertThrowsError(try TextWrite.validate(limit + "x"))
    XCTAssertThrowsError(try selectionRange("月", in: "月\n月", selection: .after))
    XCTAssertFalse(TextWrite.allowed(role: kAXTextAreaRole, subrole: kAXSecureTextFieldSubrole,
      value: draft, action: "typeText"))
    XCTAssertNoThrow(try signedCall("typeText", ["appHandle": "a", "text": poem]))
    XCTAssertThrowsError(try signedCall("typeText", ["appHandle": "a", "textRef": "r"]))
  }

  func testUnicodeInsertionStopsAfterUnconfirmedPrefix() throws {
    XCTAssertTrue(TextContext.unavailableSetter(.success, writable: false))
    XCTAssertTrue(TextContext.unavailableSetter(.attributeUnsupported, writable: false))
    XCTAssertFalse(TextContext.unavailableSetter(.success, writable: true))
    XCTAssertFalse(TextContext.unavailableSetter(.cannotComplete, writable: false))
    let content = String(repeating: "月", count: 19) + "👩🏽‍💻\ne\u{301}"
    let chunks = try UnicodeInsertion.chunks(content)
    XCTAssertTrue(TextWrite.matches(chunks.joined(), content))
    let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 49, keyDown: true))
    for part in chunks {
      XCTAssertNoThrow(try UnicodeInsertion.encode(Array(part.utf16), on: event))
    }
    XCTAssertThrowsError(try UnicodeInsertion.encode(Array(content.utf16), on: event))
    XCTAssertEqual(chunks.last, "👩🏽‍💻\ne\u{301}")
    XCTAssertThrowsError(try UnicodeInsertion.chunks("e" + String(repeating: "\u{301}", count: 21)))
    let start = UnicodeInsertion.State(value: "🥑尾", caret: 2)
    var sent = [UInt16]()
    func send(_ state: UnicodeInsertion.State, _ units: [UInt16]) throws -> KeyGuardian.Result {
      XCTAssertEqual(state.caret, 2 + sent.count)
      sent += units
      return .completed
    }
    XCTAssertEqual(UnicodeInsertion.apply(content, to: start, send: send, verify: { _ in false }),
      .interrupted)
    XCTAssertEqual(sent, Array(chunks[0].utf16))
    sent = []
    XCTAssertEqual(UnicodeInsertion.apply(content, to: start, send: send, verify: { next in
      next.caret == 2 + sent.count && TextWrite.matches(next.value,
        "🥑" + String(decoding: sent, as: UTF16.self) + "尾")
    }), .completed)
    XCTAssertEqual(sent, Array(content.utf16))
    for status in [KeyGuardian.Result.refused, .interrupted, .isolated] {
      XCTAssertEqual(UnicodeInsertion.apply(content, to: start, send: { _, _ in status },
        verify: { _ in XCTFail("No confirmed release"); return true }), status)
    }
    XCTAssertEqual(UnicodeInsertion.apply(content, to: start, send: { state, _ in
      state.caret == start.caret ? .completed : .refused
    }, verify: { _ in true }), .interrupted)
  }

  func testTwoWindowsWithMatchingFields() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_EDIT_LAB"] == "1")
    try runLab(vision: false)
  }

  func testNewDocumentRetiresEvidenceAndRestrictsFirstWrite() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_EDIT_LAB"] == "1")
    try runLab(vision: false, documents: true)
  }

  func testLocalDocumentNavigation() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_NAV_LAB"] == "1")
    try runLab(vision: false, navigation: true)
  }

  func testGuardedEditorKeys() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_KEY_LAB"] == "1")
    try XCTSkipUnless(Permissions.probe().ready && CGPreflightPostEventAccess()
      && desktopAvailable(), "Requires preauthorized idle desktop")
    _ = try KeyboardLayout.current()
    try runLab(vision: false, navigation: true, keys: true)
  }

  func testAuthorizedWindowVision() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_VISION_LAB"] == "1")
    try runLab(vision: true)
  }

  func testAuthorizedWindowPointer() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_POINTER_LIVE"] == "1")
    try runLab(vision: true, pointer: true)
  }

  func testAuthorizedDocumentLayout() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_LAYOUT_LAB"] == "1")
    try XCTSkipUnless(Permissions.probe().ready, "Requires existing AX and screen permissions")
    try XCTSkipUnless(desktopAvailable() && ActivityTracker.idle, "Requires an idle desktop")
    try runLab(vision: false, layout: true)
  }

  private func runLab(vision: Bool, pointer: Bool = false, navigation: Bool = false,
    layout: Bool = false, keys: Bool = false, documents: Bool = false) throws {
    try XCTSkipUnless(Permissions.probe().ready, "Requires existing AX and screen permissions")
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let bundle = dir.appendingPathComponent("AGHEditLab.app")
    let contents = bundle.appendingPathComponent("Contents")
    let executable = contents.appendingPathComponent("MacOS/AGHEditLab")
    try FileManager.default.createDirectory(
      at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let id = "ai.agnes.test.editlab"
    let info = [
      "CFBundleIdentifier": id, "CFBundleExecutable": "AGHEditLab",
      "CFBundlePackageType": "APPL", "CFBundleVersion": "1",
    ]
    try PropertyListEncoder().encode(info).write(to: contents.appendingPathComponent("Info.plist"))
    let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("Fixtures/EditLab.swift")
    let compiler = Process()
    compiler.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
    compiler.arguments = ["swiftc", source.path, "-o", executable.path]
    try compiler.run()
    compiler.waitUntilExit()
    try demand(compiler.terminationStatus == 0)

    let child = Process()
    let commands = Pipe()
    let events = Pipe()
    child.executableURL = executable
    if vision { child.arguments = ["--vision"] }
    if pointer { child.arguments = ["--vision", "--twins"] }
    if layout { child.arguments = ["--layout", "--vision"] }
    if navigation { child.arguments = ["--navigation"] }
    if documents { child.arguments = ["--documents"] }
    child.standardInput = commands
    child.standardOutput = events
    try child.run()
    defer {
      if child.isRunning { child.terminate() }
      child.waitUntilExit()
    }
    func expectEvent(_ state: UInt8) throws {
      try demand(events.fileHandleForReading.readData(ofLength: 1) == Data([state]))
    }
    try expectEvent(1)
    let app = try XCTUnwrap(NSRunningApplication(processIdentifier: child.processIdentifier))
    let process = try XCTUnwrap(ProcessRef(app))
    try demand(
      process.bundle == id && process.location.path == bundle.resolvingSymlinksInPath().path)
    if (vision || layout || navigation) && !app.isActive {
      // A process started through a pipe may not be granted foreground
      // activation by AppKit. Bring only this disposable fixture forward.
      let config = NSWorkspace.OpenConfiguration()
      config.activates = true
      config.createsNewApplicationInstance = false
      config.addsToRecentItems = false
      config.promptsUserIfNeeded = false
      let ready = expectation(description: "EditLab foreground window")
      NSWorkspace.shared.openApplication(at: bundle, configuration: config) { opened, error in
        XCTAssertNil(error)
        XCTAssertEqual(opened?.processIdentifier, child.processIdentifier)
        ready.fulfill()
      }
      wait(for: [ready], timeout: 5)
      let until = Date(timeIntervalSinceNow: 2)
      while !app.isActive && Date() < until {
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
      }
      try demand(app.isActive && NSWorkspace.shared.frontmostApplication == app)
    }
    if vision {
      try commands.fileHandleForWriting.write(contentsOf: Data([4]))
      try expectEvent(1)
    }
    let access = SessionFence(watchLauncher: {
      if keys { XCTFail("A single key must be released by its sender") }
      return KeyWatchTests.peer()
    })
    try access.open("lab", 1)
    // The document scenario uses the same AX-only session as the signed
    // sample. A desktop grant also invalidates tokens on occlusion changes.
    let desktop = try Desktop(process: process, ownedSample: documents, access: access,
      authorizedDesktop: !documents, stepKeys: navigation)
    func interfere(_ byte: UInt8) throws {
      try commands.fileHandleForWriting.write(contentsOf: Data([byte]))
      try expectEvent(1)
    }
    func list() throws -> [Object] {
      try access.heartbeat()
      return try desktop.listWindows(baseline: ref(), deadline: .now + .seconds(5), check: {})
    }
    func row(_ title: String) throws -> Object {
      let rows = try list()
      let matches = try rows.filter {
        let id = try $0.string("windowId")
        if pointer {
          return desktop.windowSnapshot?.rows[id]?.focus?.receiver == (title == "Target")
        }
        return $0["title"] as? String == title
      }
      XCTAssertEqual(matches.count, 1)
      return try XCTUnwrap(matches.first)
    }
    func capture(_ title: String) throws -> Observation {
      let target = try row(title).string("windowId")
      try desktop.perform("getState", ["windowId": target, "details": true])
      return try XCTUnwrap(desktop.observations[target])
    }
    func field(_ obs: Observation, _ label: String = "Body") throws -> ElementState {
      try XCTUnwrap(obs.elements.first { $0.label == label && $0.control.role == kAXTextAreaRole })
    }
    func address(_ obs: Observation, _ el: ElementState) -> Object {
      ["windowId": obs.target, "snapshotId": obs.id, "elementId": el.id]
    }
    func set(_ obs: Observation, _ el: ElementState, _ value: Any) throws {
      let params = address(obs, el).merging(["value": value]) { $1 }
      let result = try desktop.perform("setValue", params)
      XCTAssertEqual(result["dispatched"] as? Bool, true)
    }
    XCTAssertEqual(try list().count, 2)
    if layout {
      func change(_ method: String, _ title: String, _ fields: Object = [:]) throws {
        let target = try row(title).string("windowId")
        let result = try desktop.perform(method, fields.merging(["windowId": target]) { $1 })
        XCTAssertEqual(result["dispatched"] as? Bool, true)
        if !fields.isEmpty {
          let actual = try row(title).object("bounds")
          for (key, value) in fields { XCTAssertEqual(try actual.number(key), value as? Int) }
        }
      }
      let sibling = try row("Other").object("bounds")
      let start = try row("Target").object("bounds")
      try change("moveWindow", "Target", ["x": try start.number("x") + 8, "y": try start.number("y") + 4])
      try change("resizeWindow", "Target", ["width": try start.number("width") + 8,
        "height": try start.number("height") + 4])
      try change("minimizeWindow", "Target")
      try change("restoreWindow", "Target")
      let unchanged = try row("Other").object("bounds")
      for key in ["x", "y", "width", "height"] {
        XCTAssertEqual(try unchanged.number(key), try sibling.number(key))
      }
      try change("closeWindow", "Other")
      // AX focus can still change while listing the remaining window. A
      // stale read requires a fresh enumeration, never a second close.
      let until = ContinuousClock.now + .seconds(1)
      let remaining: [Object]
      while true {
        do {
          remaining = try list()
          break
        } catch Refusal.stale where .now < until {
          RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
        }
      }
      XCTAssertEqual(remaining.count, 1)
      XCTAssertEqual(try remaining.first?.string("title"), "Target")
      XCTAssertThrowsError(try change("closeWindow", "Target"))
      try commands.fileHandleForWriting.write(contentsOf: Data([9]))
      try expectEvent(9)
      return
    }
    if navigation {
      try interfere(4)
      RunLoop.current.run(until: Date(timeIntervalSinceNow: 1.2))
      let arbiter = try InputArbiter(access)
      defer { withExtendedLifetime(arbiter) {} }
      final class Outcome { var result: Result<Object, Error>? }
      func press(_ key: String, _ modifiers: [String]) throws {
        let observation = try capture("Target")
        let target = observation.target
        let done = expectation(description: key)
        let outcome = Outcome()
        DispatchQueue.global().async {
          outcome.result = Result {
            try desktop.perform("pressKey", ["windowId": target, "key": key, "modifiers": modifiers])
          }
          done.fulfill()
        }
        guard XCTWaiter.wait(for: [done], timeout: 6) == .completed else { throw Refusal.unconfirmed }
        let result = try XCTUnwrap(outcome.result)
        let response = try result.get()
        XCTAssertEqual(response["dispatched"] as? Bool, true, key)
      }
      if keys {
        for (key, text, caret) in [("Space", "🥑 \n月", 3), ("Backspace", "🥑\n月", 2),
          ("Delete", "🥑月", 2), ("ArrowLeft", "🥑月", 0)] {
          try press(key, [])
          let actual = try field(capture("Target"))
          XCTAssertEqual(actual.value, text)
          XCTAssertEqual(actual.insertionPoint, caret, key)
        }
        try press("ArrowRight", ["shift"])
        let selected = try field(capture("Target"))
        XCTAssertEqual(selected.value, "🥑月")
        XCTAssertEqual(selected.text?.selection, NSRange(location: 0, length: 2))
      } else {
        try press("ArrowUp", ["command"])
        XCTAssertEqual(try field(capture("Target")).insertionPoint, 0)
        try press("ArrowDown", ["command", "shift"])
        XCTAssertEqual(try field(capture("Target")).text?.selection, NSRange(location: 0, length: 4))
      }
      XCTAssertEqual(try field(capture("Other")).value, "Protected draft")
      return
    }
    let original = try capture("Target")
    if documents {
      // capture already listed the windows. Re-enumerating a locally paired
      // document with no focus baseline would invalidate its element IDs.
      let before = try Set(desktop.publishedWindows.map { try $0.string("windowId") })
      XCTAssertEqual(before.count, 2)
      let button = try XCTUnwrap(original.elements.first { $0.label == "New Document" })
      let command = address(original, button)
      try desktop.perform("invoke", command)
      XCTAssertThrowsError(try desktop.perform("invoke", command))
      let after = try Set(list().map { try $0.string("windowId") })
      XCTAssertEqual(after.count, 3)
      XCTAssertTrue(before.isSubset(of: after))
      let added = after.subtracting(before)
      XCTAssertEqual(added.count, 1)
      let only = try XCTUnwrap(added.first)
      let blocked = try capture("Target")
      XCTAssertThrowsError(try set(blocked, field(blocked), "wrong"))
      let blank = try capture("Created")
      XCTAssertEqual(blank.target, only)
      try set(blank, field(blank), "New draft")
      let saved = try capture("Created")
      XCTAssertEqual(try field(saved).value, "New draft")
      let selection = try address(saved, field(saved)).merging(["text": "draft"]) { $1 }
      try desktop.perform("selectText", selection)
      XCTAssertEqual(try field(capture("Target")).value, "")
      XCTAssertEqual(try field(capture("Other")).value, "Protected draft")
      return
    }
    if pointer {
      let option = try XCTUnwrap(original.elements.first { $0.control.role == kAXCheckBoxRole })
      let click = address(original, option)
      try desktop.perform("wait", ["windowId": original.target, "after": original.id, "timeoutMs": 10])
      XCTAssertThrowsError(try desktop.perform("click", click))
      let current = try capture("Target")
      let box = try XCTUnwrap(current.elements.first { $0.control.role == kAXCheckBoxRole })
      let cursor = try XCTUnwrap(CGEvent(source: nil)?.location)
      try desktop.perform("click", address(current, box))
      XCTAssertEqual(CGEvent(source: nil)?.location, cursor)
      try commands.fileHandleForWriting.write(contentsOf: Data([7]))
      try expectEvent(1)
      try expectEvent(0)
      return
    }
    if vision {
      let params: Object = ["windowId": original.target]
      let result = try desktop.perform("screenshot", params)
      let encoded = try XCTUnwrap(result["data"] as? String)
      let png = try XCTUnwrap(Data(base64Encoded: encoded))
      XCTAssertNotNil(NSImage(data: png))
      let latest = try XCTUnwrap(desktop.observations[original.target])
      XCTAssertNotEqual(latest.id, original.id)
      XCTAssertTrue(latest.elements.isEmpty)
      XCTAssertNotNil(latest.visual)
      try interfere(5)
      XCTAssertThrowsError(try desktop.perform("screenshot", params))
      return
    }
    let box = try XCTUnwrap(original.elements.first { $0.control.role == kAXCheckBoxRole })
    var params = address(original, box)
    params["appHandle"] = desktop.instance
    let call = try signedCall("listActions", params)
    let actions = try XCTUnwrap(desktop.operate(call, lease: "lab", deadline: .now + .seconds(3),
      check: {}) as? [String])
    let name = try XCTUnwrap(actions.first { $0 == kAXPressAction })
    let schema = try signedCall("getActionSchema", ["action": name])
    let spec = try XCTUnwrap(desktop.operate(schema, lease: "lab", deadline: .now + .seconds(3),
      check: {}) as? Object)
    XCTAssertTrue(try spec.object("properties").object("argument").object("not").isEmpty)
    let bad = try signedCall("listActions", params.merging(["elementId": ref()]) { _, value in value })
    XCTAssertThrowsError(try desktop.operate(bad, lease: "lab", deadline: .now + .seconds(3), check: {}))
    // A failed listing cannot bind a schema to a different element or revive it after a write.
    let afterFailure = try XCTUnwrap(desktop.operate(schema, lease: "lab", deadline: .now + .seconds(3),
      check: {}) as? Object)
    XCTAssertEqual(afterFailure as NSDictionary, spec as NSDictionary)
    let forged = try signedCall("getActionSchema", ["action": "AXWindow.AXUnknown.Set"])
    XCTAssertThrowsError(try desktop.operate(forged, lease: "lab", deadline: .now + .seconds(3), check: {}))
    params["action"] = name
    let write = try signedCall("performAction", params, names: actions)
    _ = try desktop.operate(write, lease: "lab", deadline: .now + .seconds(3), check: {})
    XCTAssertNoThrow(try desktop.operate(schema, lease: "lab", deadline: .now + .seconds(3), check: {}))
    XCTAssertThrowsError(try desktop.operate(write, lease: "lab", deadline: .now + .seconds(3), check: {}))
    let delta = try desktop.perform("wait", ["windowId": original.target, "after": original.id, "timeoutMs": 1500])
    XCTAssertEqual(delta["changed"] as? Bool, true)
    let next = try capture("Target")
    let level = try XCTUnwrap(next.elements.first { $0.control.role == kAXSliderRole })
    XCTAssertThrowsError(try set(next, level, 11))
    let fresh = try capture("Target")
    try set(fresh, XCTUnwrap(fresh.elements.first { $0.control.role == kAXSliderRole }), 7)
    XCTAssertEqual(try capture("Target").elements.first { $0.control.role == kAXSliderRole }?.catalog.setting,
      .range(0, 10, 7))
    let other = try capture("Other")
    let first = try capture("Target")
    XCTAssertThrowsError(try set(first, field(other), "wrong"))
    let stale = try capture("Target")
    try interfere(1)
    XCTAssertThrowsError(try set(stale, field(stale), "wrong"))
    try interfere(2)
    let edit = try capture("Target")
    let lines = "山中月\n水上舟👩🏽‍💻"
    try set(edit, field(edit), lines)
    let changed = try capture("Target")
    XCTAssertEqual(try field(changed).value, lines)
    let selection = try address(changed, field(changed)).merging(["text": "水上舟"]) { $1 }
    try desktop.perform("selectText", selection)
    XCTAssertEqual(try field(capture("Target")).text?.selection, NSRange(location: 4, length: 3))
    XCTAssertEqual(try field(capture("Other")).value, "Protected draft")
  }
}
