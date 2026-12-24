import AppKit
import Carbon
import XCTest

@testable import CUAFeatures

final class KeyChordTests: XCTestCase {
  private func layout(_ id: String = "US") throws -> KeyboardLayout {
    let query = [kTISPropertyInputSourceID as String: "com.apple.keylayout." + id] as CFDictionary
    let sources = TISCreateInputSourceList(query, true).takeRetainedValue() as NSArray
    let source = try XCTUnwrap(sources.firstObject) as! TISInputSource
    let raw = try XCTUnwrap(TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData))
    return KeyboardLayout(
      id: id, data: Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data,
      keyboard: 40)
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
