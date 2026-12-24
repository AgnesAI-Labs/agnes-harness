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
  // Physical US base keys only. Even with Shift, these cannot authorize text input.
  private static let symbols: [String: Int] = [
    "0": kVK_ANSI_0, "1": kVK_ANSI_1, "2": kVK_ANSI_2, "3": kVK_ANSI_3, "4": kVK_ANSI_4,
    "5": kVK_ANSI_5, "6": kVK_ANSI_6, "7": kVK_ANSI_7, "8": kVK_ANSI_8, "9": kVK_ANSI_9,
    "`": kVK_ANSI_Grave, "-": kVK_ANSI_Minus, "=": kVK_ANSI_Equal,
    "[": kVK_ANSI_LeftBracket, "]": kVK_ANSI_RightBracket, "\\": kVK_ANSI_Backslash,
    ";": kVK_ANSI_Semicolon, "'": kVK_ANSI_Quote, ",": kVK_ANSI_Comma,
    ".": kVK_ANSI_Period, "/": kVK_ANSI_Slash,
  ]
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
    if base.isEmpty && (Self.symbols[key] != nil || (key.utf8.count == 1 && ("a"..."z").contains(key))) {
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
    case "o", "s", "w", "z", "f", "g":
      try demand(flags == .maskCommand || (key == "z" && base == .maskCommand))
      route = .consequence
    default:
      try demand(flags.isEmpty && key.hasPrefix("F") && Self.fixed[key] != nil)
      route = .function
    }
  }

  func resolve(_ layout: @autoclosure () throws -> KeyboardLayout) throws -> KeyStroke {
    var eventFlags = flags
    let code: CGKeyCode
    if let fixed = Self.fixed[key] ?? Self.symbols[key] {
      code = CGKeyCode(fixed)
      if key.hasPrefix("Arrow") { eventFlags.insert(.maskNumericPad) }
      if route == .function { eventFlags.insert(.maskSecondaryFn) }
    } else {
      // Command layouts (including Dvorak-QWERTY) can differ from text.
      // Control bindings use the unmodified letter, not its control byte.
      code = try layout().letterCode(
        key, command: flags.contains(.maskCommand),
        shift: flags.contains(.maskShift))
    }
    return KeyStroke(code: code, flags: eventFlags)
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
