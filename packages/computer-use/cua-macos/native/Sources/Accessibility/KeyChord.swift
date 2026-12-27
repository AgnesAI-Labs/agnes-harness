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

extension KeyChord {
  // Direct virtual-key resolution for application-scoped key dispatch.
  // Named keys retain their physical codes regardless of the active layout.
  static func directStroke(key: String, modifiers: [String]) throws -> KeyStroke {
    let modifierTable: [(String, CGKeyCode, CGEventFlags)] = [
      ("command", 55, .maskCommand), ("cmd", 55, .maskCommand),
      ("shift", 56, .maskShift),
      ("option", 58, .maskAlternate), ("alt", 58, .maskAlternate),
      ("control", 59, .maskControl), ("ctrl", 59, .maskControl),
      ("fn", 63, .maskSecondaryFn),
    ]
    var flags = CGEventFlags()
    for raw in modifiers {
      guard let item = modifierTable.first(where: { $0.0 == raw.lowercased() }) else {
        throw Refusal.invalidRequest
      }
      flags.formUnion(item.2)
    }
    let keyName = key.lowercased()
    if let mod = modifierTable.first(where: { $0.0 == keyName }) {
      return KeyStroke(code: mod.1, flags: flags.union(mod.2))
    }
    var codeName = keyName
    if keyName == "+" || keyName == "plus" {
      flags.insert(.maskShift)
      codeName = "="
    }
    return KeyStroke(code: try directKeyCode(codeName), flags: flags)
  }

  private static func directKeyCode(_ key: String) throws -> CGKeyCode {
    switch key {
    case "kp_0": return 82
    case "kp_1": return 83
    case "kp_2": return 84
    case "kp_3": return 85
    case "kp_4": return 86
    case "kp_5": return 87
    case "kp_6": return 88
    case "kp_7": return 89
    case "kp_8": return 91
    case "kp_9": return 92
    case "kp_decimal": return 65
    case "kp_separator": return 95
    case "kp_multiply": return 67
    case "kp_add": return 69
    case "kp_clear": return 71
    case "kp_divide": return 75
    case "kp_enter": return 76
    case "kp_subtract": return 78
    case "kp_equal": return 81
    case "return", "enter": return 36
    case "tab": return 48
    case "space": return 49
    case "delete", "backspace": return 51
    case "escape", "esc": return 53
    case "capslock": return 57
    case "home": return 115
    case "pageup": return 116
    case "del", "forward_delete": return 117
    case "end": return 119
    case "pagedown": return 121
    case "left", "left_arrow": return 123
    case "right", "right_arrow": return 124
    case "down", "down_arrow": return 125
    case "up", "up_arrow": return 126
    case "f1": return 122
    case "f2": return 120
    case "f3": return 99
    case "f4": return 118
    case "f5": return 96
    case "f6": return 97
    case "f7": return 98
    case "f8": return 100
    case "f9": return 101
    case "f10": return 109
    case "f11": return 103
    case "f12": return 111
    case "a": return 0
    case "s": return 1
    case "d": return 2
    case "f": return 3
    case "h": return 4
    case "g": return 5
    case "z": return 6
    case "x": return 7
    case "c": return 8
    case "v": return 9
    case "b": return 11
    case "q": return 12
    case "w": return 13
    case "e": return 14
    case "r": return 15
    case "y": return 16
    case "t": return 17
    case "1": return 18
    case "2": return 19
    case "3": return 20
    case "4": return 21
    case "6": return 22
    case "5": return 23
    case "=": return 24
    case "9": return 25
    case "7": return 26
    case "-": return 27
    case "8": return 28
    case "0": return 29
    case "]": return 30
    case "o": return 31
    case "u": return 32
    case "[": return 33
    case "i": return 34
    case "p": return 35
    case "l": return 37
    case "j": return 38
    case "'": return 39
    case "k": return 40
    case ";": return 41
    case "\\": return 42
    case ",": return 43
    case "/": return 44
    case "n": return 45
    case "m": return 46
    case ".": return 47
    case "`": return 50
    default: throw Refusal.invalidRequest
    }
  }
}
