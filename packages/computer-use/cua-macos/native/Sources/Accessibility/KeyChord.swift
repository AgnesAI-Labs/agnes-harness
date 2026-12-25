import AppKit
import Carbon

// Resolve the physical binding only. The caller must authorize its route.
struct KeyStroke: Equatable {
  let code: CGKeyCode
  let flags: CGEventFlags
}

struct KeyChord: Equatable {
  enum Route {
    case editor, scroll, focus, selection, creation
    case consequence, clipboard, switchApp, function, printable
  }

  private static let fixed: [String: Int] = [
    "Enter": kVK_Return, "Escape": kVK_Escape, "Tab": kVK_Tab, "Space": kVK_Space,
    "Backspace": kVK_Delete, "Delete": kVK_ForwardDelete,
    "Home": kVK_Home, "End": kVK_End, "PageUp": kVK_PageUp, "PageDown": kVK_PageDown,
    "ArrowLeft": kVK_LeftArrow, "ArrowRight": kVK_RightArrow,
    "ArrowUp": kVK_UpArrow, "ArrowDown": kVK_DownArrow,
    "F1": kVK_F1, "F2": kVK_F2, "F3": kVK_F3, "F4": kVK_F4,
    "F5": kVK_F5, "F6": kVK_F6, "F7": kVK_F7, "F8": kVK_F8,
    "F9": kVK_F9, "F10": kVK_F10, "F11": kVK_F11, "F12": kVK_F12,
  ]
  // These are logical characters, never a US virtual-key table.
  private static let symbols = Set(#"0123456789`-=[]\;',./"#.map(String.init))
  private static let modifierFlags: [(String, CGEventFlags)] = [
    ("meta", .maskCommand), ("ctrl", .maskControl), ("alt", .maskAlternate), ("shift", .maskShift),
  ]
  let key: String
  let flags: CGEventFlags
  let route: Route

  init(_ name: String, _ modifiers: [String]) throws {
    let matched = Self.modifierFlags.filter { modifiers.contains($0.0) }
    // Unknown and repeated modifiers must not disappear during normalization.
    try demand(modifiers.count == matched.count)
    key = ["Esc": "Escape", "Return": "Enter"][name] ?? name
    flags = matched.reduce([]) { $0.union($1.1) }
    let base = flags.subtracting(.maskShift)
    if base.isEmpty && (Self.symbols.contains(key) || (key.utf8.count == 1 && ("a"..."z").contains(key))) {
      route = .printable
      return
    }
    switch key {
    case "a" where flags == .maskCommand: route = .selection
    case "n" where flags == .maskCommand: route = .creation
    case "c", "v", "x":
      try demand(flags == .maskCommand || flags == .maskControl)
      route = .clipboard
    case "Tab":
      try demand(base.isEmpty || base == .maskCommand)
      route = base.isEmpty ? .focus : .switchApp
    case "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown":
      // Control + arrow can change Spaces. Never issue it to the session.
      try demand(base.isEmpty || base == .maskAlternate || base == .maskCommand)
      route = .editor
    case "Space", "Delete", "Backspace":
      try demand(flags.isEmpty)
      route = .editor
    case "Home", "End", "PageUp", "PageDown":
      try demand(flags.isEmpty)
      route = .scroll
    case "b" where flags == .maskControl, "f" where flags == .maskControl:
      route = .editor
    case "Enter", "Escape":
      try demand(flags.isEmpty)
      route = .consequence
    case "o", "s", "w", "z", "f", "g", "l":
      try demand(flags == .maskCommand || (key == "z" && base == .maskCommand))
      route = .consequence
    default:
      try demand(flags.isEmpty && key.hasPrefix("F") && Self.fixed[key] != nil)
      route = .function
    }
  }

  var requiresLayout: Bool { Self.fixed[key] == nil }

  func resolve(_ layout: @autoclosure () throws -> KeyboardLayout) throws -> KeyStroke {
    guard let code = Self.fixed[key] else { return try layout().stroke(key, flags: flags) }
    var eventFlags = flags
    if key.hasPrefix("Arrow") { eventFlags.insert(.maskNumericPad) }
    if route == .function { eventFlags.insert(.maskSecondaryFn) }
    return KeyStroke(code: CGKeyCode(code), flags: eventFlags)
  }
}

extension KeyChord {
  var horizontalMove: Bool {
    ["ArrowLeft", "ArrowRight"].contains(key) && flags.subtracting(.maskShift).isEmpty
  }

  var isCandidate: Bool {
    let mods = modifiers
    return Self.candidates.contains { $0.0 == key && $0.1 == mods }
  }

  // Command plus vertical arrows stays AX-only, even with Shift.
  var directed: Bool { horizontalMove || isCandidate }

  // Limits describe individual chords, not a Cartesian product of all
  // advertised keys and modifiers. Existing arrow rows keep their contract.
  static let candidates: [(String, [String])] = [
    ("Space", []), ("Backspace", []), ("Delete", []), ("Home", []), ("End", []),
    ("PageUp", []), ("PageDown", []), ("Tab", []), ("Tab", ["shift"]),
    ("b", ["ctrl"]), ("f", ["ctrl"]),
    ("ArrowUp", []), ("ArrowDown", []),
    ("ArrowUp", ["shift"]), ("ArrowDown", ["shift"]),
    ("ArrowLeft", ["alt"]), ("ArrowRight", ["alt"]),
    ("ArrowLeft", ["alt", "shift"]), ("ArrowRight", ["alt", "shift"]),
    ("ArrowLeft", ["meta"]), ("ArrowRight", ["meta"]),
    ("ArrowLeft", ["meta", "shift"]), ("ArrowRight", ["meta", "shift"]),
  ]

  var limit: String { (modifiers + [key]).joined(separator: "+") }

  var modifiers: [String] {
    Self.modifierFlags.compactMap { flags.contains($0.1) ? $0.0 : nil }
  }
}
