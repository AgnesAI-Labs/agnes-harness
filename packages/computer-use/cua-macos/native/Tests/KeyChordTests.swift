import AppKit
import Carbon
import CryptoKit
import XCTest

@testable import CUAFeatures
@testable import MacPrivateAPI

final class KeyChordTests: XCTestCase {
  func testFieldConfirmationRequiresTheExactWriteAndAnUnmodifiedWindowKey() throws {
    let key = SymmetricKey(size: .bits256)
    let operation = ref()
    func call(_ extra: Object = [:], receipt: String? = "previous") throws -> MethodCall {
      let params: Object = ["appHandle": "a", "windowId": "w", "key": "Enter"]
      let data = try JSONSerialization.data(withJSONObject: ["method": "pressKey",
        "params": params.merging(extra) { $1 }] as Object)
      let fields = ["agh-method-v2", "client", "test", "lease", operation, "tool", "1", "1",
        sha(data), "fieldWrite", "previous"]
      let mac = HMAC<SHA256>.authenticationCode(for: Data(fields.joined(separator: "\u{0}").utf8), using: key)
      return try MethodCall(["request": String(decoding: data, as: UTF8.self), "grantRevision": 1,
        "cancelEpoch": 1, "operationId": operation, "toolUseId": "tool", "permit": Data(mac).base64EncodedString()],
        connection: "test", lease: "lease", key: key, fieldWrite: receipt)
    }
    XCTAssertTrue(try call().confirmsField)
    XCTAssertThrowsError(try call(receipt: nil))
    XCTAssertThrowsError(try call(receipt: "other"))
    XCTAssertThrowsError(try call(["modifiers": ["meta"]]))
    XCTAssertThrowsError(try call(["key": "Tab"]))
    XCTAssertThrowsError(try call(["useSystemInput": true]))
    XCTAssertTrue(FieldWrite.accepts("https://example.org/#"))
    for value in ["http://example.org", "https://a:b@example.org/", "https://example.org/?x",
      "https://example.org/path", "javascript:void(0)", "https://example.org/\n"] {
      XCTAssertFalse(FieldWrite.accepts(value))
    }
  }

  private func layout(_ id: String = "US") throws -> KeyboardLayout {
    let query = [kTISPropertyInputSourceID as String: "com.apple.keylayout." + id] as CFDictionary
    let sources = TISCreateInputSourceList(query, true).takeRetainedValue() as NSArray
    let source = try XCTUnwrap(sources.firstObject) as! TISInputSource
    let raw = try XCTUnwrap(TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData))
    return KeyboardLayout(
      id: id, data: Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data,
      keyboard: 40)
  }

  func testPhysicalCodesDoNotAssumeUSOrRequireATranslatorForFixedKeys() throws {
    func unknown() throws -> KeyboardLayout { throw Refusal.unavailable }
    let arrow = try KeyChord("ArrowLeft", ["shift"]).resolve(unknown())
    XCTAssertEqual(arrow, KeyStroke(code: CGKeyCode(kVK_LeftArrow), flags: [.maskShift, .maskNumericPad]))
    let kind = kTISTypeKeyboardLayout as String
    let source = try KeyboardSource(kind: kind, id: "fixed", keyboard: 40, data: nil)
    try source.requireSame(source)
    XCTAssertEqual(try KeyChord("ArrowLeft", ["shift"]).resolve(source.layout), arrow)
    XCTAssertEqual(try HeldKey("ArrowLeft", ["shift"], layout: source.layout).stroke, arrow)
    XCTAssertThrowsError(try HeldKey("b", ["ctrl"], layout: source.layout))
    XCTAssertThrowsError(try source.requireSame(nil))
    XCTAssertThrowsError(try source.requireSame(KeyboardSource(kind: kind, id: "other", keyboard: 40, data: nil)))
    XCTAssertThrowsError(try source.requireSame(KeyboardSource(kind: kind, id: "fixed", keyboard: 41, data: nil)))
    let short = try KeyboardSource(kind: kind, id: "fixed", keyboard: 40, data: Data([1]))
    XCTAssertThrowsError(try short.layout)
    XCTAssertEqual(try KeyChord("ArrowLeft", ["shift"]).resolve(short.layout), arrow)
    let changed = try KeyboardSource(kind: kind, id: "fixed", keyboard: 41, data: nil)
    for key in ["ArrowLeft", "Tab", "PageDown"] {
      let shortcut = try Shortcut(params: ["appHandle": "a", "windowId": "w", "key": key])
      XCTAssertNoThrow(try source.requireSame(short, for: shortcut))
      XCTAssertThrowsError(try source.requireSame(changed, for: shortcut))
      XCTAssertThrowsError(try source.requireSame(nil, for: shortcut))
    }
    let controlF = try Shortcut(params: ["appHandle": "a", "key": "f", "modifiers": ["control"]])
    let original = try commandSource(kVK_ANSI_F, character: 102)
    let remapped = try commandSource(kVK_ANSI_F, character: 108)
    XCTAssertNoThrow(try original.requireSame(original, for: controlF))
    XCTAssertThrowsError(try original.requireSame(remapped, for: controlF))
    XCTAssertThrowsError(try original.requireSame(remapped, for: .newDocument))
    XCTAssertThrowsError(try source.requireSame(short))
    XCTAssertThrowsError(try KeyboardSource(kind: kind, id: "", keyboard: 40, data: nil))
    XCTAssertThrowsError(try KeyboardSource(
      kind: kTISTypeKeyboardInputMode as String, id: "composing", keyboard: 40, data: nil))
    for key in ["n", "1", "0", "-", "/", ";", "[", ".", "`"] {
      XCTAssertThrowsError(try KeyChord(key, []).resolve(unknown()), key)
      XCTAssertThrowsError(try KeyChord(key, []).resolve(source.layout), key)
    }
  }

  func testNamedKeysAndFunctionRowHaveDistinctPhysicalCodes() throws {
    let us = try layout()
    let names =
      [
        "Enter", "Tab", "Escape", "Space", "Backspace", "Delete",
        "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End",
        "PageUp", "PageDown",
      ] + (1...12).map { "F" + String($0) }
    let codes = [
      36, 48, 53, 49, 51, 117, 123, 124, 126, 125, 115, 119, 116, 121, 122, 120, 99, 118, 96, 97,
      98, 100, 101, 109, 103, 111,
    ]
    for (name, code) in zip(names, codes) {
      let chord = try KeyChord(name, [])
      let stroke = try chord.resolve(us)
      XCTAssertEqual(Int(stroke.code), code, name)
      let (down, up) = try stroke.events()
      XCTAssertEqual(down.type, .keyDown)
      XCTAssertEqual(up.type, .keyUp)
      for event in [down, up] {
        let native = try XCTUnwrap(NSEvent(cgEvent: event))
        XCTAssertEqual(Int(native.keyCode), code, name)
      }
      if name.hasPrefix("F") {
        XCTAssertEqual(chord.route, .function)
        XCTAssertTrue(stroke.flags.contains(.maskSecondaryFn))
      }
    }
    XCTAssertEqual(try KeyChord("Esc", []), try KeyChord("Escape", []))
    XCTAssertEqual(try KeyChord("Return", []), try KeyChord("Enter", []))
  }

  func testCommandLettersResolveUnderActualLayoutAndShift() throws {
    let us = try layout()
    let french = try layout("French")
    for (letter, code) in zip(
      ["n", "o", "a", "c", "v", "x", "z", "s", "w", "f", "g"],
      [45, 31, 0, 8, 9, 7, 6, 1, 13, 3, 5])
    {
      let stroke = try KeyChord(letter, ["meta"]).resolve(us)
      XCTAssertEqual(stroke.code, CGKeyCode(code))
      XCTAssertEqual(stroke.flags, .maskCommand)
    }
    XCTAssertEqual(try KeyChord("a", ["meta"]).resolve(french).code, CGKeyCode(kVK_ANSI_Q))
    for mods in [["shift", "meta"], ["meta", "shift"]] {
      let redo = try KeyChord("z", mods).resolve(french)
      XCTAssertEqual(redo.code, CGKeyCode(kVK_ANSI_W))
      XCTAssertEqual(redo.flags, [.maskShift, .maskCommand])
    }
  }

  func testPrintableKeysResolveWithoutGrantingInput() throws {
    let us = try layout()
    let names = "abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;',./"
    for mods in [[String](), ["shift"]] {
      var codes = Set<CGKeyCode>()
      for name in names.map(String.init) {
        let chord = try KeyChord(name, mods)
        let stroke = try chord.resolve(us)
        XCTAssertTrue(codes.insert(stroke.code).inserted, name)
        XCTAssertEqual(stroke.flags, mods.isEmpty ? [] : .maskShift)
        XCTAssertFalse(chord.directed)
        XCTAssertThrowsError(try Shortcut(params: ["appHandle": "a", "key": name, "modifiers": mods]))
        XCTAssertThrowsError(try KeyEffect.editor(chord, value: "abc", caret: 1))
        let binding = KeyWatch.Binding(
          parent: 11, target: 12, launched: 1, tag: 123,
          code: stroke.code, hold: KeyWatch.heldLimit, key: name, modifiers: mods)
        XCTAssertThrowsError(try binding.heldKey(layout: { us }).stroke)
      }
    }
  }

  func testFocusedArrowLimitsAndSemanticRoutes() throws {
    let limits = try KeyChord.candidates.map { try KeyChord($0.0, $0.1).limit }
    let expected = [
      "ArrowUp", "ArrowDown", "shift+ArrowUp", "shift+ArrowDown",
      "alt+ArrowLeft", "alt+ArrowRight", "alt+shift+ArrowLeft", "alt+shift+ArrowRight",
      "meta+ArrowLeft", "meta+ArrowRight", "meta+shift+ArrowLeft", "meta+shift+ArrowRight",
    ]
    XCTAssertEqual(limits.filter { $0.contains("Arrow") }.sorted(), expected.sorted())
    var r: Object = ["appHandle": "a"]
    for limit in expected {
      let parts = limit.split(separator: "+").map(String.init)
      r["key"] = parts.last
      r["modifiers"] = Array(parts.dropLast().reversed())
      XCTAssertEqual(try Shortcut(params: r).mechanism, "CGEventToPid")
      XCTAssertThrowsError(try Shortcut(params: r.merging(["holdMs": 1]) { _, new in new }))
    }
    r["modifiers"] = ["shift"]
    for name in ["ArrowLeft", "ArrowRight"] {
      r["key"] = name
      XCTAssertEqual(try Shortcut(params: r), .move(right: name == "ArrowRight", shift: true))
    }
    r["modifiers"] = ["meta"]
    for name in ["n", "a"] {
      r["key"] = name
      XCTAssertEqual(try Shortcut(params: r).mechanism, name == "n" ? "AXPress" : "AXSelectedTextRange")
    }
  }

  // Keep the window off screen. Supply only the receiving window number,
  // using the actual characters, key code and flags AppKit decoded from CG.
  @MainActor
  private func deliver(_ stroke: KeyStroke, to window: NSWindow) throws {
    XCTAssertFalse(window.isVisible)
    let pair = try stroke.events()
    for event in [pair.0, pair.1] {
      let e = try XCTUnwrap(NSEvent(cgEvent: event))
      let local = try XCTUnwrap(
        NSEvent.keyEvent(
          with: e.type, location: .zero, modifierFlags: e.modifierFlags, timestamp: e.timestamp,
          windowNumber: window.windowNumber, context: nil, characters: try XCTUnwrap(e.characters),
          charactersIgnoringModifiers: try XCTUnwrap(e.charactersIgnoringModifiers),
          isARepeat: false, keyCode: e.keyCode))
      window.sendEvent(local)
      XCTAssertFalse(window.isVisible)
    }
  }

  @MainActor
  func testOffscreenEditorReadsBackConsecutiveStrokes() throws {
    _ = NSApplication.shared
    let us = try layout()
    let frame = NSRect(x: 0, y: 0, width: 500, height: 200)
    let window = NSWindow(contentRect: frame, styleMask: .titled, backing: .buffered, defer: true)
    let editor = NSTextView(frame: frame)
    window.contentView = editor
    let otherWindow = NSWindow(
      contentRect: frame, styleMask: .titled, backing: .buffered, defer: true)
    let other = NSTextView(frame: frame)
    otherWindow.contentView = other
    XCTAssertTrue(otherWindow.makeFirstResponder(other))
    other.string = "unchanged"
    XCTAssertTrue(window.makeFirstResponder(editor))
    editor.string = "ab🥑 cd\nsecond line"
    editor.setSelectedRange(NSRange(location: 2, length: 0))
    for name in ["ArrowRight", "ArrowLeft", "Space", "Backspace", "Delete", "ArrowDown", "ArrowUp"]
    {
      let chord = try KeyChord(name, [])
      let before = editor.string
      let effect = try KeyEffect.editor(
        chord, value: before, caret: editor.selectedRange().location)
      try deliver(chord.resolve(us), to: window)
      XCTAssertTrue(
        effect.matches(before: before, after: editor.string, selection: editor.selectedRange()),
        name)
      XCTAssertEqual(other.string, "unchanged")
    }
    XCTAssertEqual(editor.string, "ab cd\nsecond line")
    // A private view can establish newline behavior, never permission for
    // Enter on a live, possibly submitting control.
    editor.setSelectedRange(NSRange(location: 2, length: 0))
    try deliver(KeyChord("Enter", []).resolve(us), to: window)
    XCTAssertEqual(editor.string, "ab\n cd\nsecond line")
    editor.string = "ab cd\nsecond line"
    for (name, mods) in [
      ("ArrowLeft", ["shift"]), ("ArrowRight", ["alt", "shift"]),
      ("ArrowUp", ["shift"]), ("ArrowLeft", ["alt", "shift"]), ("ArrowRight", ["alt"]),
      ("ArrowLeft", ["meta"]), ("ArrowRight", ["meta"]), ("ArrowRight", ["meta", "shift"]),
      ("ArrowLeft", ["meta", "shift"]), ("ArrowDown", ["shift"]),
      ("ArrowRight", []), ("ArrowLeft", ["alt"]), ("f", ["ctrl"]), ("b", ["ctrl"]),
    ] {
      editor.setSelectedRange(NSRange(location: 2, length: 0))
      let chord = try KeyChord(name, mods)
      let before = editor.string
      let effect = try KeyEffect.editor(chord, value: before, caret: 2)
      try deliver(chord.resolve(us), to: window)
      XCTAssertTrue(
        effect.matches(before: before, after: editor.string, selection: editor.selectedRange()),
        "\(name) \(mods) \(editor.selectedRange())")
    }
  }

  func testConsequenceAndOwnershipAreNotInferredFromMapping() throws {
    // Layout resolution alone must not authorize an app or window command.
    let address = try KeyChord("l", ["meta"])
    XCTAssertEqual(address.route, .consequence)
    XCTAssertFalse(address.directed)
    for code in [kVK_ANSI_L, kVK_ANSI_Q] {
      let source = try commandSource(code, character: 108)
      XCTAssertEqual(try address.resolve(source.layout).code, CGKeyCode(code))
      let binding = KeyWatch.Binding(parent: 11, target: 12, launched: 1, tag: 13,
        code: CGKeyCode(code), hold: KeyWatch.heldLimit, key: "l", modifiers: ["meta"])
      XCTAssertThrowsError(try binding.heldKey(layout: { try source.layout }))
    }
    for key in ["l", "f", "s"] {
      var params: Object = ["appHandle": "app", "key": key, "modifiers": ["command"]]
      for window in [nil, "window"] {
        params["windowId"] = window
        let call = try signedCall("pressKey", params)
        XCTAssertThrowsError(try Shortcut(params: call.params))
      }
    }
    for (name, mods) in [
      ("Enter", []), ("Return", []), ("Escape", []), ("Tab", ["meta"]),
      ("Tab", ["meta", "shift"]), ("ArrowUp", ["alt"]), ("ArrowDown", ["alt", "shift"]),
      ("c", ["meta"]), ("v", ["meta"]), ("x", ["meta"]),
      ("v", ["ctrl"]), ("s", ["meta"]), ("w", ["meta"]), ("F1", []),
    ] {
      let chord = try KeyChord(name, mods)
      XCTAssertFalse(chord.directed)
      XCTAssertThrowsError(try Shortcut(params: ["appHandle": "a", "key": name, "modifiers": mods]))
    }
    for (key, mods) in [
      ("l", ["meta", "shift"]), ("l", ["ctrl"]), ("l", ["meta", "meta"]),
      ("Tab", ["shift", "shift"]), ("ArrowLeft", ["ctrl"]), ("q", ["meta"]),
      ("Space", ["meta"]), ("F13", []), ("v", ["command"]),
      ("Escape", ["meta", "alt"]), ("q", ["meta", "ctrl"]), ("3", ["meta", "shift"]),
      ("4", ["meta", "shift"]), ("5", ["meta", "shift"]), ("`", ["meta"]),
      ("v", ["meta", "shift"]), ("Enter", ["meta"]), ("Return", ["ctrl"]),
      ("ArrowRight", ["ctrl", "shift"]), ("ArrowUp", ["meta", "alt"]),
      ("ArrowDown", ["shift", "alt", "meta", "ctrl"]), ("ArrowDown", ["fn"]),
    ] {
      XCTAssertThrowsError(try KeyChord(key, mods))
    }
    for (name, modifiers) in KeyChord.candidates {
      let request: Object = ["appHandle": "a", "key": name, "modifiers": modifiers]
      XCTAssertEqual(try Shortcut(params: request).mechanism, "CGEventToPid")
      for patch: Object in [
        ["holdMs": 1], ["phase": "down"], ["interaction": "system_input"],
        ["interaction": "background"], ["keyUp": false],
      ] {
        XCTAssertThrowsError(try Shortcut(params: request.merging(patch) { _, new in new }))
      }
    }
  }

  @MainActor
  func testOffscreenFocusAndPageMovement() throws {
    _ = NSApplication.shared
    let us = try layout()
    let frame = NSRect(x: 0, y: 0, width: 400, height: 140)
    let window = NSWindow(contentRect: frame, styleMask: .titled, backing: .buffered, defer: true)
    let first = NSTextField(frame: NSRect(x: 5, y: 50, width: 120, height: 24))
    let second = NSTextField(frame: NSRect(x: 5, y: 15, width: 120, height: 24))
    window.contentView?.addSubview(first)
    window.contentView?.addSubview(second)
    first.nextKeyView = second
    second.nextKeyView = first
    XCTAssertTrue(window.makeFirstResponder(first))
    try deliver(KeyChord("Tab", []).resolve(us), to: window)
    XCTAssertTrue(second.currentEditor() === window.firstResponder)
    try deliver(KeyChord("Tab", ["shift"]).resolve(us), to: window)
    XCTAssertTrue(first.currentEditor() === window.firstResponder)

    // Esc cancels a search. A plain NSTextField may retain its editor.
    let search = NSSearchField(frame: first.frame)
    search.stringValue = "needle"
    window.contentView?.addSubview(search)
    XCTAssertTrue(window.makeFirstResponder(search))
    XCTAssertEqual(search.stringValue, "needle")
    try deliver(KeyChord("Escape", []).resolve(us), to: window)
    XCTAssertEqual(search.stringValue, "")

    let scroll = NSScrollView(frame: frame)
    let editor = NSTextView(frame: NSRect(x: 0, y: 0, width: 400, height: 2000))
    editor.string = String(repeating: "Document\n", count: 160)
    scroll.documentView = editor
    window.contentView = scroll
    XCTAssertTrue(window.makeFirstResponder(editor))
    editor.layoutManager?.ensureLayout(for: try XCTUnwrap(editor.textContainer))
    for name in ["PageDown", "PageUp", "End", "Home"] {
      let old = editor.visibleRect.minY
      try deliver(KeyChord(name, []).resolve(us), to: window)
      let y = editor.visibleRect.minY
      XCTAssertTrue(name == "PageDown" || name == "End" ? y > old : y < old, "\(name) \(old) \(y)")
    }
  }

  func testWatchDecodesOnlyTheBoundStrokeAndReleasesOnceOnEOF() throws {
    let us = try layout()
    let chord = try KeyChord("ArrowRight", ["shift", "alt"])
    let stroke = try chord.resolve(us)
    var binding = KeyWatch.Binding(
      parent: 11, target: 12, launched: 1, tag: 123,
      code: stroke.code, hold: KeyWatch.heldLimit, key: chord.key, modifiers: chord.modifiers)
    let data = try JSONEncoder().encode(binding)
    let peer = try JSONDecoder().decode(KeyWatch.Binding.self, from: data)
    XCTAssertEqual(try peer.heldKey(layout: { us }).stroke, stroke)
    XCTAssertEqual(stroke.flags, [.maskShift, .maskAlternate, .maskNumericPad])
    binding.key = "ArrowLeft"
    XCTAssertThrowsError(try binding.heldKey(layout: { us }).stroke)
    binding.key = "v"
    binding.modifiers = ["meta"]
    XCTAssertThrowsError(try binding.heldKey(layout: { us }).stroke)

    var sockets: [Int32] = [-1, -1]
    try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
    let owner = try WatchLink(sockets[0])
    let child = try WatchLink(sockets[1])
    let receipt = try HeldKeyReceipt(peer.heldKey(layout: { us }))
    let (down, up) = try receipt.events()
    receipt.observe(.keyDown, down)
    XCTAssertTrue(owner.send(Data([1])))
    owner.end()
    var releases = 0
    XCTAssertTrue(
      KeyWatch.monitor(child, hold: peer.hold, receipt: receipt, canRelease: { true }) {
        releases += 1
        receipt.observe(.keyUp, up)
      })
    XCTAssertEqual(releases, 1)
    XCTAssertFalse(receipt.held)
    XCTAssertEqual(try KeyChord("Space", []).resolve(us).flags, [])
  }

  func testWrongEffectCannotBeConfirmedByAnEventReceipt() throws {
    let value = "e\u{301}🥑\na\nb"
    let edit = try KeyEffect.editor(KeyChord("Delete", []), value: value, caret: 2)
    let caret = NSRange(location: 2, length: 0)
    XCTAssertTrue(edit.matches(before: value, after: "e\u{301}\na\nb", selection: caret))
    XCTAssertFalse(edit.matches(before: value, after: "é\na\nb", selection: caret))
    XCTAssertFalse(edit.matches(before: value, after: value, selection: caret))
    XCTAssertThrowsError(try KeyEffect.editor(KeyChord("Backspace", []), value: value, caret: 0))
    XCTAssertThrowsError(try KeyEffect.editor(KeyChord("Delete", []), value: value, caret: 3))
    let down = try KeyEffect.editor(KeyChord("ArrowDown", ["shift"]), value: value, caret: 2)
    for wrong in [
      NSRange(location: 2, length: 0), NSRange(location: 2, length: 2),
      NSRange(location: 2, length: 6), NSRange(location: 0, length: 5),
    ] {
      XCTAssertFalse(down.matches(before: value, after: value, selection: wrong))
    }
    let old = NSRange(location: 2, length: 3)
    let page = KeyEffect.scroll("PageUp", old)
    XCTAssertFalse(page.matches(before: value, after: value, selection: caret, visible: old))
    XCTAssertFalse(page.matches(before: value, after: value, selection: caret, visible: nil))
  }
}

extension KeyChordTests {
  func testLayoutTranslatesCharactersOnlyOnTheRequiredLayer() throws {
    let digit = CGKeyCode(kVK_ANSI_1)
    let us = try KeyboardLayout.stroke("1", flags: []) { code, flags in
      code == digit && flags.isEmpty ? 49 : nil
    }
    let shifted = try KeyboardLayout.stroke("1", flags: []) { code, flags in
      code == digit && flags == .maskShift ? 49 : nil
    }
    XCTAssertEqual(us, KeyStroke(code: digit, flags: []))
    XCTAssertEqual(shifted, KeyStroke(code: digit, flags: .maskShift))
    let command = try KeyboardLayout.stroke("a", flags: .maskCommand) { code, flags in
      code == CGKeyCode(flags == .maskCommand ? kVK_ANSI_Q : kVK_ANSI_A) ? 97 : nil
    }
    XCTAssertEqual(command, KeyStroke(code: CGKeyCode(kVK_ANSI_Q), flags: .maskCommand))
    XCTAssertThrowsError(try KeyboardLayout.stroke("/", flags: []) { _, _ in nil })
    XCTAssertThrowsError(try KeyboardLayout.stroke("/", flags: []) { _, _ in 47 })
    XCTAssertThrowsError(try KeyboardLayout.stroke("1", flags: []) { code, _ in
      code == CGKeyCode(kVK_ANSI_Keypad1) ? 49 : nil
    })
  }

  private func route(_ form: KeyEventRoute.Form = .sequence, window: String? = "original",
    held: [String] = [], modifiers: [String] = ["alt", "shift"], key: String = "ArrowLeft",
    post: Bool = true, verified: Bool = true, safe: Bool = true, publicOnly: Bool = false,
    sample: Bool = false, disabled: Bool = false, proof: Bool = true,
    layout: KeyboardLayout? = nil, launched: UInt64 = 9, otherReceiver: Bool = false
  ) throws -> KeyEventRoute {
    let host = PrivateAPIHost(build: "offline", arch: "arm64", wordSize: 8)
    let availability = PrivateAvailability(host: host, symbols: publicOnly ? [] : [.postPID],
      disabled: disabled ? [.privatePID] : [])
    let acceptance = PrivateAcceptance(host: host, mechanisms: [.privatePID, .publicPID],
      receipts: [.process(.skyLight), .process(.coreGraphics)])
    return try KeyEventRoute(target: .init(pid: 42, launched: launched, window: window),
      chord: KeyChord(key, modifiers), held: held, layout: layout, form: form,
      availability: availability, acceptance: proof ? acceptance : nil, postAllowed: post,
      isolatedOwnedSample: sample, inputSourceSafe: safe, verifiedReceiver: { route in
        guard verified else { return nil }
        return otherReceiver ? .init(pid: 42, launched: launched, window: "sibling") : route.target
      })
  }

  func testDirectedRouteRequiresIndependentKeyboardEvidenceAndNeverDowngrades() throws {
    XCTAssertEqual(try route().delivery, .skyLight)
    XCTAssertNotEqual(try route(), try route(sample: true))
    XCTAssertEqual(try route(publicOnly: true, sample: true).delivery, .coreGraphics)
    XCTAssertThrowsError(try route(publicOnly: true))
    XCTAssertThrowsError(try route(sample: true, disabled: true))
    XCTAssertThrowsError(try route(post: false))
    XCTAssertThrowsError(try route(proof: false))
    XCTAssertThrowsError(try route(verified: false))
    XCTAssertThrowsError(try route(safe: false))
    XCTAssertThrowsError(try route(window: nil))
    XCTAssertThrowsError(try route(window: ""))
    XCTAssertThrowsError(try route(launched: 0))
    XCTAssertThrowsError(try route(otherReceiver: true))
    XCTAssertThrowsError(try route(held: ["shift"]))
    XCTAssertThrowsError(try route(held: ["meta"], modifiers: [], key: "v"))
    XCTAssertThrowsError(try route(held: ["ArrowLeft"], modifiers: []))
    XCTAssertThrowsError(try route(window: nil, modifiers: ["meta"], key: "n"))
    let layout = KeyboardLayout(id: "fixture", data: Data(), keyboard: 40)
    let app = try route(.flags, window: nil, modifiers: ["meta"], key: "n", layout: layout)
    XCTAssertNil(app.target.window)
    XCTAssertThrowsError(try DirectedKeyPress(app, make: { $0 }))
    XCTAssertThrowsError(try route(.flags, window: nil, modifiers: ["meta"], key: "n",
      verified: false, layout: layout))
  }

  private final class Handle {
    let delivery: PrivateAvailability.Delivery
    init(_ delivery: PrivateAvailability.Delivery) { self.delivery = delivery }
  }

  func testWindowChordUsesTheAcceptedFormAndRechecksTheSameEvidenceAtPreparation() throws {
    let host = PrivateAPIHost(build: "offline", arch: "arm64", wordSize: 8)
    let available = PrivateAvailability(host: host, symbols: [.axWindow, .postPID])
    let chord = try KeyChord("Tab", ["shift"])
    let source = try KeyboardSource(kind: kTISTypeKeyboardLayout as String, id: "fixed", keyboard: 40, data: nil)
    let stroke = try chord.resolve(source.layout)
    let receiver = PrivateAcceptance.Stroke(pid: 42, launched: 9, window: 81,
      key: chord.limit, code: stroke.code, flags: stroke.flags.rawValue)
    func proof(_ forms: [PrivateAcceptance.KeyForm]) -> PrivateAcceptance {
      .init(host: host, mechanisms: [.keyboard, .privatePID, .axIdentity],
        receipts: Set(forms.map { .keyboard(.skyLight, receiver, $0) }).union([.process(.skyLight)]))
    }
    func resolve(_ forms: [PrivateAcceptance.KeyForm], number: UInt32 = 81,
      current: UInt32? = 81, pid: pid_t = 42, launch: UInt64 = 9, key: KeyChord? = nil,
      element: Int = 1, input: KeyboardSource? = nil
    ) throws -> KeyEventRoute {
      try KeyEventRoute(window: "original",
        binding: AXWindowBinding(pid: pid, launched: launch, element: element, number: number),
        screenID: current, chord: key ?? chord, source: input ?? source, stroke: stroke, availability: available,
        accepted: proof(forms), postAllowed: true)
    }
    let original = try resolve([.flags])
    let switched = try KeyboardSource(kind: kTISTypeKeyboardLayout as String, id: "other", keyboard: 40, data: nil)
    // Even the same process, catalog number and fixed key cannot rebind a prepared event.
    XCTAssertNotEqual(original, try resolve([.flags], element: 2))
    XCTAssertNotEqual(original, try resolve([.flags], input: switched))
    let changedKeyboard = try KeyboardSource(kind: kTISTypeKeyboardLayout as String,
      id: "fixed", keyboard: 41, data: nil)
    XCTAssertNotEqual(original, try resolve([.flags], input: changedKeyboard))
    let sameSource = try KeyboardSource(kind: kTISTypeKeyboardLayout as String,
      id: "fixed", keyboard: 40, data: Data([1]))
    XCTAssertEqual(original, try resolve([.flags], input: sameSource))
    XCTAssertThrowsError(try resolve([]))
    XCTAssertThrowsError(try resolve([.flags], number: 82))
    XCTAssertThrowsError(try resolve([.flags], number: 82, current: 82))
    XCTAssertThrowsError(try resolve([.flags], current: nil))
    XCTAssertThrowsError(try resolve([.flags], pid: 43))
    XCTAssertThrowsError(try resolve([.flags], launch: 10))
    XCTAssertThrowsError(try resolve([.flags], key: KeyChord("Tab", [])))
    for form in [PrivateAcceptance.KeyForm.flags, .sequence] {
      let route = try resolve([form])
      XCTAssertEqual(route.form, form)
      var events = [KeyEventStep]()
      func prepare(_ forms: [PrivateAcceptance.KeyForm]) throws {
        _ = try route.prepare(availability: available, accepted: proof(forms), postAllowed: true,
          keyFree: { _ in true }, delivery: { (handle: Handle) in handle.delivery }
        ) { steps, pid, sample in
          XCTAssertEqual(pid, 42)
          XCTAssertFalse(sample)
          events = steps
          return steps.map { _ in Handle(.skyLight) }
        }
      }
      XCTAssertThrowsError(try prepare([]))
      XCTAssertThrowsError(try prepare([form == .flags ? .sequence : .flags]))
      XCTAssertTrue(events.isEmpty)
      try prepare([form])
      XCTAssertEqual(events.map(\.down), form == .flags ? [true, false] : [true, true, false, false])
    }
  }

  func testPreparedChordRejectsAPartialOrMismatchedBatchBeforeClaim() throws {
    let binding = try route()
    for fault in ["none", "host", "disabled", "permission", "proof", "route", "busyMain", "nil",
      "missingUp", "extra", "reused", "mixed"] {
      let host = PrivateAPIHost(build: fault == "host" ? "changed" : "offline", arch: "arm64", wordSize: 8)
      let available = PrivateAvailability(host: host, symbols: fault == "route" ? [] : [.postPID],
        disabled: fault == "disabled" ? [.privatePID] : [])
      let proof = PrivateAcceptance(host: host, mechanisms: [.privatePID, .publicPID],
        receipts: [.process(.skyLight), .process(.coreGraphics)])
      var steps = [KeyEventStep]()
      var handles = [Handle]()
      do {
        let press = try binding.prepare(availability: available, accepted: fault == "proof" ? nil : proof,
          postAllowed: fault != "permission",
          keyFree: { fault != "busyMain" || $0 != CGKeyCode(kVK_LeftArrow) },
          delivery: { (handle: Handle) in handle.delivery }
        ) { group, pid, sample in
          XCTAssertEqual(pid, binding.target.pid)
          XCTAssertFalse(sample)
          steps = group
          handles = group.map { _ in Handle(.skyLight) }
          switch fault {
          case "nil": return nil
          case "missingUp": handles.removeLast()
          case "extra": handles.append(Handle(.skyLight))
          case "reused": handles[5] = handles[0]
          case "mixed": handles[5] = Handle(.coreGraphics)
          case "none": break
          default: XCTFail("Unexpected preparation for \(fault)")
          }
          return handles
        }
        XCTAssertEqual(fault, "none")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("A11-42-" + ref())
        let login = try LoginLock(path: url.path)
        defer { try? FileManager.default.removeItem(at: url) }
        let windows = WindowActivity()
        windows.publish(["original": .init(pid: binding.target.pid, id: 81)])
        try windows.select("original")
        let fence = SessionFence(windowActivity: windows)
        try fence.protectKeys(login.marker)
        let owner = KeyGuardian.Owner(lease: "lease", action: "press", epoch: 1)
        try fence.open(owner.lease, owner.epoch)
        var order = [Int]()
        let result = try fence.dispatch(owner.lease, epoch: owner.epoch, action: owner.action, activity: 0) {
          func perform() -> KeyGuardian.Result {
            press.perform(in: fence, owner: owner, activity: 0, check: { releasing in
              XCTAssertEqual(releasing, order.count >= 3)
              return binding
            }, pause: {},
              canRelease: { target, _ in target == binding.target }, send: { _, pair in
                XCTAssertNil(try? login.marker.snapshot())
                XCTAssertEqual(pair.step, steps[order.count])
                order.append(handles.firstIndex { $0 === pair.event } ?? -1)
                return .sent
              }, verifyEffect: { order == Array(0..<6) })
          }
          let first = perform()
          XCTAssertEqual(perform(), .refused)
          return first
        }
        XCTAssertEqual(result, .completed)
        XCTAssertEqual(order, Array(0..<6))
        XCTAssertTrue(try login.marker.snapshot().isEmpty)
      } catch Refusal.unavailable {
        XCTAssertNotEqual(fault, "none")
      }
    }
  }

  func testPreparedRefusalReleasesOnlyAttemptedDowns() throws {
    let binding = try route()
    for refused in 0..<6 {
      let press = try DirectedKeyPress(binding, make: { $0 })
      var attempts = [KeyEventStep]()
      let result = press.run(check: { binding }, pause: {}, canRelease: { _, _ in true },
        send: { _, step in
          attempts.append(step)
          return attempts.count == refused + 1 ? .notSent : .sent
        })
      XCTAssertEqual(result, refused == 0 ? .refused : refused < 3 ? .interrupted : .isolated)
      let owned = attempts.prefix(min(refused, 3)).map(\.code)
      XCTAssertEqual(attempts.filter { !$0.down }.map(\.code), owned.reversed())
      XCTAssertEqual(press.run(check: { binding }, pause: {}, canRelease: { _, _ in true },
        send: { _, _ in XCTFail("replay"); return .sent }), .refused)
    }
  }

  func testDirectedPressPreparesEveryReleaseAndRestoresOnlyItsOwnFlags() throws {
    typealias Step = DirectedKeyPress<KeyEventStep>
    let left = CGKeyCode(kVK_LeftArrow)
    let shift = CGKeyCode(kVK_Shift)
    let alt = CGKeyCode(kVK_Option)
    let all: CGEventFlags = [.maskAlternate, .maskShift, .maskNumericPad]
    let sequence = try route()
    let flags = try route(.flags)
    let single = try Step(flags, make: { $0 })
    // A flags pair must not be runnable as an unguarded sequence.
    var bypass = [KeyEventStep]()
    XCTAssertEqual(single.run(check: { flags }, pause: {}, canRelease: { _, _ in true },
      send: { _, event in bypass.append(event); return .sent }), .refused)
    XCTAssertTrue(bypass.isEmpty)
    XCTAssertThrowsError(try Step(sequence) { step in
      if step.code == left && !step.down { throw Refusal.unavailable }
      return step
    })
    for (binding, codes, flags) in [
      (sequence, [alt, shift, left, left, shift, alt],
        [CGEventFlags.maskAlternate, [.maskAlternate, .maskShift], all, all, .maskAlternate, []]),
      (try route(held: ["alt"], modifiers: ["shift"]), [shift, left, left, shift],
        [[.maskAlternate, .maskShift], all, all, .maskAlternate]),
    ] {
      var prepared = [KeyEventStep]()
      let press = try Step(binding) { prepared.append($0); return $0 }
      var sent = [KeyEventStep]()
      let result = press.run(check: { binding }, pause: {}, canRelease: { _, _ in true }, send: { route, event in
        XCTAssertEqual(route, binding)
        XCTAssertTrue(prepared.contains(event))
        XCTAssertEqual(prepared.count, codes.count)
        sent.append(event)
        return .sent
      })
      XCTAssertEqual(result, .completed)
      // The one-shot transport returns a positional handle for every step.
      XCTAssertEqual(prepared, sent)
      XCTAssertEqual(sent.map(\.code), codes)
      XCTAssertEqual(sent.map(\.flags), flags)
      XCTAssertEqual(sent.map(\.down), codes.indices.map { $0 < codes.count / 2 })
      XCTAssertEqual(sent.map(\.type), codes.indices.map { i in
        codes[i] == left ? (i < codes.count / 2 ? .keyDown : .keyUp) : .flagsChanged
      })
      XCTAssertEqual(press.run(check: { binding }, pause: {},
        canRelease: { _, _ in true }, send: { _, _ in XCTFail(); return .sent }), .refused)
    }
  }

  func testDirectedInterruptionNeverReplaysOrReleasesAnUnpressedKey() throws {
    let original = try route()
    let alt = CGKeyCode(kVK_Option), shift = CGKeyCode(kVK_Shift), left = CGKeyCode(kVK_LeftArrow)
    let keys = [alt, shift, left]
    for cut in 0...6 {
      var sent = [KeyEventStep]()
      let press = try DirectedKeyPress(original, make: { $0 })
      let result = press.run(check: {
        if sent.count >= cut { throw CancellationError() }
        return original
      }, pause: {}, canRelease: { _, _ in true }, send: { route, step in
        XCTAssertEqual(route.target, original.target)
        sent.append(step)
        return .sent
      })
      XCTAssertEqual(result, cut == 0 ? .refused : .interrupted)
      let own = Array(keys.prefix(cut))
      XCTAssertEqual(sent.filter(\.down).map(\.code), own)
      XCTAssertEqual(sent.filter { !$0.down }.map(\.code), own.reversed())
    }
    for changed in [try route(window: "other"), try route(launched: 10), try route(.flags),
      try route(publicOnly: true, sample: true), try route(layout: .init(id: "changed", data: Data(), keyboard: 0))] {
      let press = try DirectedKeyPress(original, make: { $0 })
      var sent = [KeyEventStep]()
      let result = press.run(check: { sent.isEmpty ? original : changed }, pause: {},
        canRelease: { _, _ in true }, send: { route, step in
          XCTAssertEqual(route, original)
          sent.append(step)
          return .sent
        })
      XCTAssertEqual(result, .interrupted)
      XCTAssertEqual(sent.map(\.code), [alt, alt])
    }
    for lostUp in [false, true] {
      let press = try DirectedKeyPress(original, make: { $0 })
      var sent = [KeyEventStep]()
      let result = press.run(check: { original }, pause: {}, canRelease: { _, _ in true }, send: { _, event in
        sent.append(event)
        return event.code != shift || event.down == lostUp ? .sent : .unconfirmed
      })
      XCTAssertEqual(result, lostUp ? .isolated : .interrupted)
      XCTAssertEqual(sent.map(\.code), lostUp ? [alt, shift, left, left, shift, alt] : [alt, shift, shift, alt])
    }
  }
}

extension KeyChordTests {
  func testDirectedGuardianKeepsTheWholeChordUnderOneMarker() throws {
    for reason in ["revoke", "unsafe", "noEffect", "verified", "borrowed", "missingWindow",
      "guardianStop", "guardianBeforeDown", "focusPeer", "focusOther", "focusEarly", "focusStop"] {
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("stage4-A034-" + ref())
      let login = try LoginLock(path: url.path)
      defer { try? FileManager.default.removeItem(at: url) }
      let windows = WindowActivity()
      if reason != "missingWindow" {
        windows.publish(["original": .init(pid: 42, id: 81)])
        try windows.select("original")
      }
      let fence = SessionFence(windowActivity: windows)
      try fence.protectKeys(login.marker)
      let owner = KeyGuardian.Owner(lease: "lease", action: "press", epoch: 1)
      try fence.open(owner.lease, owner.epoch)
      let focus = reason.hasPrefix("focus")
      let binding = try focus ? route(modifiers: ["shift"], key: "Tab")
        : reason == "borrowed" ? route(held: ["alt"], modifiers: ["shift"]) : route()
      let press = try DirectedKeyPress(binding, make: { $0 })
      var sent = [KeyEventStep]()
      let result = try fence.dispatch(owner.lease, epoch: 1, action: owner.action, activity: 0) {
        press.perform(in: fence, owner: owner, activity: 0, check: { releasing in
          if focus { XCTAssertFalse(releasing) }
          if reason == "guardianBeforeDown" { fence.keys.cancel(owner.action) }
          // Shift must not move focus. Tab is expected to do so, before its own up.
          if focus && sent.count >= (reason == "focusEarly" ? 1 : 2) { throw Refusal.stale }
          return binding
        }, pause: {},
          canRelease: { target, code in
            XCTAssertEqual(target, binding.target)
            return reason != "unsafe" || code != CGKeyCode(kVK_Shift)
          }, send: { _, event in
            XCTAssertNil(try? login.marker.snapshot())
            sent.append(event)
            if ["guardianStop", "focusStop"].contains(reason) && sent.count == 2 {
              fence.keys.cancel(owner.action)
            }
            if reason == "revoke" && sent.count == 2 { _ = try? fence.stop("lease", epoch: 2) }
            return .sent
          }, verifyEffect: { reason == "verified" || reason == "focusPeer" || reason == "focusStop" })
      }
      if focus {
        let shift = CGKeyCode(kVK_Shift), tab = CGKeyCode(kVK_Tab)
        XCTAssertEqual(result, reason == "focusPeer" ? .completed : .interrupted, reason)
        XCTAssertEqual(sent.map(\.code), reason == "focusEarly" ? [shift, shift] : [shift, tab, tab, shift])
        XCTAssertEqual(sent.map(\.down), reason == "focusEarly" ? [true, false] : [true, true, false, false])
        XCTAssertTrue(try login.marker.snapshot().isEmpty)
        continue
      }
      if ["borrowed", "missingWindow", "guardianBeforeDown"].contains(reason) {
        XCTAssertEqual(result, .refused)
        XCTAssertTrue(sent.isEmpty)
        XCTAssertTrue(try login.marker.snapshot().isEmpty)
        continue
      }
      XCTAssertEqual(sent.filter(\.down).count, ["revoke", "guardianStop"].contains(reason) ? 2 : 3)
      XCTAssertEqual(sent.last?.code, CGKeyCode(kVK_Option))
      XCTAssertEqual(sent.last?.down, false)
      if reason == "unsafe" {
        XCTAssertEqual(result, .isolated)
        XCTAssertTrue(fence.keys.blocked)
        XCTAssertThrowsError(try login.marker.snapshot())
        XCTAssertFalse(sent.contains { !$0.down && $0.code == CGKeyCode(kVK_Shift) })
      } else {
        XCTAssertEqual(result, reason == "verified" ? .completed : .interrupted)
        XCTAssertTrue(try login.marker.snapshot().isEmpty)
      }
    }
  }
}

extension KeyChordTests {
  func testDirectedFlagsReleaseImmediatelyEvenWhenTheKeyMovesFocus() throws {
    for reason in ["tab", "stop", "before", "permission", "transport", "receiver", "form",
      "downLost", "upLost", "unsafe", "ignored", "notSent"] {
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("stage4-A034-" + ref())
      let login = try LoginLock(path: url.path)
      defer { try? FileManager.default.removeItem(at: url) }
      let windows = WindowActivity()
      windows.publish(["original": .init(pid: 42, id: 81)])
      try windows.select("original")
      let fence = SessionFence(windowActivity: windows)
      try fence.protectKeys(login.marker)
      let owner = KeyGuardian.Owner(lease: "lease", action: "tab", epoch: 1)
      try fence.open(owner.lease, owner.epoch)
      let binding = try route(.flags, modifiers: ["shift"], key: "Tab", publicOnly: true, sample: true)
      let press = try DirectedKeyPress(binding, make: { $0 })
      var sent = [Bool]()
      let result = try fence.dispatch(owner.lease, epoch: 1, action: owner.action, activity: 0) {
        press.perform(in: fence, owner: owner, activity: 0, check: { releasing in
          XCTAssertFalse(releasing)
          if reason == "before" { fence.keys.cancel(owner.action) }
          // After Tab the old focus is no longer a valid precondition.
          if !sent.isEmpty { throw Refusal.stale }
          return try self.route(reason == "form" ? .sequence : .flags,
            window: reason == "receiver" ? "other" : "original", modifiers: ["shift"], key: "Tab",
            post: reason != "permission", publicOnly: reason != "transport", sample: true)
        }, pause: { XCTFail("A single pair cannot delay its release") },
          canRelease: { target, code in
            XCTAssertEqual(target, binding.target)
            XCTAssertEqual(code, CGKeyCode(kVK_Tab))
            return reason != "unsafe"
          }, send: { route, event in
            XCTAssertEqual(route, binding)
            XCTAssertEqual(event.flags, .maskShift)
            XCTAssertEqual(event.code, CGKeyCode(kVK_Tab))
            XCTAssertEqual(event.type, event.down ? .keyDown : .keyUp)
            XCTAssertNil(try? login.marker.snapshot())
            if reason == "notSent" {
              XCTAssertTrue(event.down)
              return .notSent
            }
            sent.append(event.down)
            if event.down && reason == "stop" { fence.keys.cancel(owner.action) }
            return reason == (event.down ? "downLost" : "upLost") ? .unconfirmed : .sent
          }, verifyEffect: { reason != "ignored" })
      }
      switch reason {
      case "before", "permission", "transport", "receiver", "form", "notSent":
        XCTAssertEqual(result, .refused, reason)
        XCTAssertTrue(sent.isEmpty, reason)
      case "unsafe", "upLost":
        XCTAssertEqual(result, .isolated, reason)
        XCTAssertTrue(fence.keys.blocked)
        XCTAssertThrowsError(try login.marker.snapshot())
        XCTAssertEqual(sent, reason == "unsafe" ? [true] : [true, false])
      default:
        XCTAssertEqual(result, reason == "tab" ? .completed : .interrupted, reason)
        XCTAssertEqual(sent, [true, false])
        XCTAssertTrue(try login.marker.snapshot().isEmpty)
      }
    }
  }
}

extension KeyChordTests {
  // A one-table Carbon layout for the fixture. Neither query nor change
  // the logged-in user's keyboard or input method.
  private func commandSource(_ code: Int, character: UniChar = 110) throws -> KeyboardSource {
    var data = Data()
    func append<T>(_ value: T) { withUnsafeBytes(of: value) { data.append(contentsOf: $0) } }
    var header = UCKeyboardLayout()
    header.keyLayoutHeaderFormat = UInt16(kUCKeyLayoutHeaderFormat)
    header.keyLayoutDataVersion = 0x100
    header.keyboardTypeCount = 1
    header.keyboardTypeList.keyboardTypeLast = 255
    let modifiers = UInt32(MemoryLayout<UCKeyboardLayout>.size)
    let index = modifiers + UInt32(MemoryLayout<UCKeyModifiersToTableNum>.size)
    header.keyboardTypeList.keyModifiersToTableNumOffset = modifiers
    header.keyboardTypeList.keyToCharTableIndexOffset = index
    append(header)
    var layers = UCKeyModifiersToTableNum()
    layers.keyModifiersToTableNumFormat = UInt16(kUCKeyModifiersToTableNumFormat)
    layers.modifiersCount = 1
    append(layers)
    var table = UCKeyToCharTableIndex()
    table.keyToCharTableIndexFormat = UInt16(kUCKeyToCharTableIndexFormat)
    table.keyToCharTableSize = 128
    table.keyToCharTableCount = 1
    table.keyToCharTableOffsets = index + UInt32(MemoryLayout<UCKeyToCharTableIndex>.size)
    append(table)
    for key in 0..<128 { append(key == code ? character : 0) }
    return try KeyboardSource(kind: kTISTypeKeyboardLayout as String, id: "fixture-\(code)",
      keyboard: 40, data: data)
  }

  func testMenuLessCreationNeedsAnApprovedStrokeAndOneInternalReceiver() throws {
    let host = PrivateAPIHost(build: "offline", arch: "arm64", wordSize: 8)
    let available = PrivateAvailability(host: host, symbols: [.axWindow, .postPID])
    let binding = AXWindowBinding(pid: 42, launched: 9, element: 1, number: 81)
    let roots = AXRootSources(appChildren: [1], windows: [1], focused: 1)
    let before = try DocumentWindows(roots, ownedRole: { _ in kAXWindowRole }, document: { _ in "original" })
    for code in [kVK_ANSI_N, kVK_ANSI_B] {
      let source = try commandSource(code)
      let stroke = PrivateAcceptance.Stroke(pid: 42, launched: 9, window: 81,
        key: "meta+n", code: CGKeyCode(code), flags: CGEventFlags.maskCommand.rawValue)
      func resolve(_ forms: [PrivateAcceptance.KeyForm], menu: Int? = nil,
        effect: PrivateAcceptance.KeyForm? = nil, receiver: PrivateAcceptance.Stroke? = nil,
        delivery: PrivateAvailability.Delivery = .skyLight,
        inventory: AXRootSources<Int>? = nil, approved: Bool = true, layout: KeyboardSource? = nil
      ) throws -> KeyEventRoute {
        var receipts = Set(forms.map { PrivateAcceptance.Receipt.keyboard(.skyLight, stroke, $0) })
        for accepted in (effect.map { [$0] } ?? forms) where approved {
          receipts.insert(.documentCreation(delivery, receiver ?? stroke, accepted))
        }
        let proof = PrivateAcceptance(host: host, mechanisms: [.keyboard, .privatePID, .axIdentity],
          receipts: receipts.union([.process(.skyLight)]))
        return try KeyboardInput.creation(window: "original", binding: binding, screenID: 81,
          roots: inventory ?? roots, menu: menu, source: layout ?? source,
          availability: available, accepted: proof, postAllowed: true)
      }
      XCTAssertThrowsError(try resolve([]))
      XCTAssertThrowsError(try resolve([.flags], approved: false))
      XCTAssertThrowsError(try resolve([.flags], effect: .sequence))
      XCTAssertThrowsError(try resolve([.sequence, .flags], effect: .sequence))
      XCTAssertThrowsError(try resolve([.flags], delivery: .coreGraphics))
      XCTAssertThrowsError(try resolve([.flags], receiver: .init(pid: 42, launched: 10,
        window: 81, key: "meta+n", code: CGKeyCode(code), flags: CGEventFlags.maskCommand.rawValue)))
      XCTAssertThrowsError(try resolve([.flags], menu: 2))
      XCTAssertThrowsError(try resolve([.flags], layout: commandSource(kVK_ANSI_Q)))
      for inventory in [
        AXRootSources(appChildren: [1], windows: [1], focused: nil),
        AXRootSources(appChildren: [1], windows: [1], focused: 2),
        AXRootSources(appChildren: [1, 2], windows: [1], focused: 1),
        AXRootSources(appChildren: [1], windows: [1, 2], focused: 1),
      ] { XCTAssertThrowsError(try resolve([.sequence], inventory: inventory)) }

      for reason in ["flags", "sequence", "switch", "ignored", "duplicate", "revoked"] {
        let forms: [PrivateAcceptance.KeyForm] = reason == "flags" ? [.sequence, .flags] : [.sequence]
        let route = try resolve(forms)
        XCTAssertNil(route.target.window)
        XCTAssertEqual(route.recipientWindow, "original")
        XCTAssertEqual(route.form, reason == "flags" ? .flags : .sequence)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
        let login = try LoginLock(path: url.path)
        defer { try? FileManager.default.removeItem(at: url) }
        let windows = WindowActivity()
        windows.publish(["original": .init(pid: 42, id: 81)])
        try windows.select("original")
        let fence = SessionFence(windowActivity: windows)
        try fence.protectKeys(login.marker)
        let owner = KeyGuardian.Owner(lease: "lease", action: "create", epoch: 1)
        try fence.open(owner.lease, owner.epoch)
        let press = try DirectedKeyPress(route, make: { $0 })
        var sent = [KeyEventStep]()
        var documents = [1]
        let result = try fence.dispatch(owner.lease, epoch: 1, action: owner.action, activity: 0) {
          press.perform(in: fence, owner: owner, activity: 0, check: { releasing in
            if releasing { return route }
            if !sent.isEmpty && reason == "switch" { return try resolve([.flags]) }
            return try resolve(forms, approved: sent.isEmpty || reason != "revoked")
          }, pause: {}, canRelease: { target, _ in target == route.target }, send: { selected, event in
            XCTAssertEqual(selected, route)
            sent.append(event)
            if event.type == .keyDown {
              XCTAssertEqual(event.code, CGKeyCode(code))
              XCTAssertEqual(event.flags, .maskCommand)
              if reason != "ignored" { documents.append(2) }
              if reason == "duplicate" { documents.append(3) }
            }
            return .sent
          }, verifyEffect: {
            let next = try DocumentWindows(
              AXRootSources(appChildren: documents, windows: documents, focused: documents.last),
              ownedRole: { _ in kAXWindowRole }, document: { $0 == 1 ? "original" : "new" })
            return before.confirms(next, insertedRow: false)
          })
        }
        let stopped = reason == "switch" || reason == "revoked"
        XCTAssertEqual(result, ["flags", "sequence"].contains(reason) ? .completed : .interrupted, reason)
        XCTAssertEqual(sent.filter { $0.type == .keyDown }.count, stopped ? 0 : 1)
        let command = CGKeyCode(kVK_Command), key = CGKeyCode(code)
        XCTAssertEqual(sent.map(\.code), reason == "flags" ? [key, key]
          : stopped ? [command, command] : [command, key, key, command])
        XCTAssertEqual(sent.last?.flags, reason == "flags" ? .maskCommand : [])
        XCTAssertTrue(try login.marker.snapshot().isEmpty)
      }
    }
  }
}
