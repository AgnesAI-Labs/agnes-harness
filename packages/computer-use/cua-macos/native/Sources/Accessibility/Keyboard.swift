import AppKit
import Carbon

// Fixed virtual keys still require a stable, non-IME source. Only
// character-based paths need its translation table.
struct KeyboardSource: Equatable {
  struct Identity: Equatable {
    let id: String
    let keyboard: UInt32
  }
  let id: String
  let keyboard: UInt32
  private let data: Data?
  var identity: Identity { Identity(id: id, keyboard: keyboard) }

  init(kind: String, id: String, keyboard: UInt32, data: Data?) throws {
    guard KeyboardLayout.acceptsSource(kind), !id.isEmpty else { throw Refusal.unavailable }
    self.id = id
    self.keyboard = keyboard
    self.data = data
  }

  var layout: KeyboardLayout {
    get throws {
      guard let data, data.count >= MemoryLayout<UCKeyboardLayout>.size else { throw Refusal.unavailable }
      return KeyboardLayout(id: id, data: data, keyboard: keyboard)
    }
  }

  func requireSame(_ observed: Self?, for shortcut: Shortcut? = nil) throws {
    guard let observed, identity == observed.identity else { throw Refusal.stale }
    // Only an already classified fixed stroke can ignore translation data.
    // Unspecified clients (including paste) retain the full source check.
    switch shortcut {
    case .move: return
    case .directed(let chord) where !chord.requiresLayout: return
    default: guard data == observed.data else { throw Refusal.stale }
    }
  }

  static func current() throws -> Self {
    if !Thread.isMainThread { return try DispatchQueue.main.sync { try current() } }
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
      let kind = TISGetInputSourceProperty(source, kTISPropertyInputSourceType),
      let name = TISGetInputSourceProperty(source, kTISPropertyInputSourceID)
    else { throw Refusal.unavailable }
    let data = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData).map {
      Unmanaged<CFData>.fromOpaque($0).takeUnretainedValue() as Data
    }
    return try Self(
      kind: Unmanaged<CFString>.fromOpaque(kind).takeUnretainedValue() as String,
      id: Unmanaged<CFString>.fromOpaque(name).takeUnretainedValue() as String,
      keyboard: UInt32(LMGetKbdType()), data: data)
  }
}

struct KeyboardLayout: Equatable {
  let id: String
  let data: Data
  let keyboard: UInt32

  static func acceptsSource(_ type: String) -> Bool {
    type == kTISTypeKeyboardLayout as String
  }

  func requireSame(_ observed: Self?) throws {
    guard self == observed else { throw Refusal.stale }
  }

  static func current() throws -> Self {
    try KeyboardSource.current().layout
  }

  func commandCode(_ letter: String) throws -> CGKeyCode {
    try demand(letter.utf8.count == 1 && ("a"..."z").contains(letter))
    return try stroke(letter, flags: .maskCommand).code
  }

  // Exclude the numeric keypad, function row and control keys. A keypad
  // digit must not make the ordinary digit ambiguous or replace a dead key.
  private static let characterCodes: [CGKeyCode] =
    (0...47).filter { $0 != CGKeyCode(kVK_Return) }
    + [CGKeyCode(kVK_ANSI_Grave), CGKeyCode(kVK_JIS_Yen), CGKeyCode(kVK_JIS_Underscore)]

  static func stroke(_ key: String, flags: CGEventFlags,
    translate: (CGKeyCode, CGEventFlags) -> UniChar?
  ) throws -> KeyStroke {
    try demand(key.utf8.count == 1)
    let letter = ("a"..."z").contains(key)
    let target = (letter && flags.contains(.maskShift) ? key.uppercased() : key).utf16.first!
    // Command layouts may differ from text. Control bindings use the
    // underlying character, not a control byte. Prefer an unshifted symbol.
    let layers: [CGEventFlags] = letter ? [flags.intersection([.maskCommand, .maskShift])] : [[], .maskShift]
    for layer in layers {
      let codes = characterCodes.filter { translate($0, layer) == target }
      guard codes.count <= 1 else { throw Refusal.forbidden }
      if let code = codes.first { return KeyStroke(code: code, flags: flags.union(layer)) }
    }
    throw Refusal.forbidden
  }

  func stroke(_ key: String, flags: CGEventFlags) throws -> KeyStroke {
    guard data.count >= MemoryLayout<UCKeyboardLayout>.size else { throw Refusal.unavailable }
    return try data.withUnsafeBytes { bytes in
      let layout = bytes.baseAddress!.assumingMemoryBound(to: UCKeyboardLayout.self)
      return try Self.stroke(key, flags: flags) { code, layer in
        let modifiers = (layer.contains(.maskCommand) ? cmdKey : 0)
          | (layer.contains(.maskShift) ? shiftKey : 0)
        var dead: UInt32 = 0
        var length = 0
        var output = [UniChar](repeating: 0, count: 4)
        let status = UCKeyTranslate(layout, code, UInt16(kUCKeyActionDown), UInt32(modifiers >> 8),
          keyboard, 0, &dead, output.count, &length, &output)
        return status == noErr && dead == 0 && length == 1 ? output[0] : nil
      }
    }
  }
}

enum Shortcut: Equatable {
  case newDocument, selectAll
  case directed(KeyChord)
  case move(right: Bool, shift: Bool)
  case document(end: Bool, shift: Bool)

  var traversesFocus: Bool {
    if case .directed(let chord) = self { return chord.route == .focus }
    return false
  }

  var isDirectedChord: Bool {
    if case .directed = self { return true }
    return false
  }

  var navigatesDocument: Bool {
    if case .document = self { return true }
    return false
  }

  init(params: Object) throws {
    try demand(Method.pressKey.accepts(params))
    let key = try params.string("key")
    let chord = try KeyChord(key, (params["modifiers"] as? [String] ?? []).map(methodKey))
    switch chord.route {
    case .selection: self = .selectAll
    case .creation: self = .newDocument
    default:
      let shift = chord.flags.contains(.maskShift)
      if ["ArrowUp", "ArrowDown"].contains(key) && chord.flags.contains(.maskCommand) {
        self = .document(end: key == "ArrowDown", shift: shift)
      } else if chord.horizontalMove {
        self = .move(right: key == "ArrowRight", shift: shift)
      } else {
        try demand(chord.isCandidate)
        self = .directed(chord)
      }
    }
  }

  var mechanism: String {
    switch self {
    case .newDocument: return "AXPress"
    case .selectAll, .document: return "AXSelectedTextRange"
    case .move, .directed: return "CGEventToPid"
    }
  }

  // Both the anchor and the destination must be grapheme boundaries.
  func selection(_ value: String, caret: Int) throws -> NSRange {
    let start = try TextWrite.range(CFRange(location: caret, length: 0), in: value)
    if case .document(let end, let shift) = self {
      let destination = end ? value.utf16.count : 0
      guard caret != destination else { throw Refusal.stale }
      return shift
        ? NSRange(location: min(caret, destination), length: abs(caret - destination))
        : NSRange(location: destination, length: 0)
    }
    guard case .move(let right, let shift) = self,
      let index = Range(start, in: value)?.lowerBound,
      right ? index != value.endIndex : index != value.startIndex
    else { throw Refusal.stale }
    let next = value.index(index, offsetBy: right ? 1 : -1).utf16Offset(in: value)
    return shift
      ? NSRange(location: min(caret, next), length: abs(caret - next))
      : NSRange(location: next, length: 0)
  }
}

extension AXUIElement {
  func safeKeyboardLabels(noteIdentifier: String? = nil) throws -> Bool {
    for attr in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute,
      kAXHelpAttribute] {
      try requireAXSuccess(AXUIElementSetMessagingTimeout(self, 0.25))
      var result: CFTypeRef?
      let status = AXUIElementCopyAttributeValue(self, attr as CFString, &result)
      // The Notes body advertises AXDescription but returns failure with
      // no value. Keyboard event routes never opt into this exception.
      if attr == kAXDescriptionAttribute, status == .failure, result == nil, noteIdentifier != nil {
        continue
      }
      if let raw = try axValue((status, result)) {
        guard let value = raw as? String, !KeyboardPlan.sensitive(value) else { return false }
      }
    }
    var identifier: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(self, kAXIdentifierAttribute as CFString, &identifier)
    if let noteIdentifier {
      guard status == .success, identifier as? String == noteIdentifier else { return false }
    }
    return try KeyboardPlan.safeIdentifier(status, identifier, role: read(kAXRoleAttribute) as? String)
  }
}

struct KeyboardPlan {
  // Range setters never generate events. Unicode insertion and paste
  // also require the translation table at preflight and before sending.
  let inputSource: KeyboardSource?
  var layout: KeyboardLayout {
    get throws {
      guard let inputSource else { throw Refusal.forbidden }
      return try inputSource.layout
    }
  }
  let shortcut: Shortcut?
  let stroke: KeyStroke?
  let expected: NSRange?
  private(set) var effect: KeyEffect?

  init(_ key: Shortcut?, _ el: ElementState, _ obs: Observation) throws {
    switch key {
    case .selectAll, .document: inputSource = nil
    default:
      let current = try KeyboardSource.current()
      try current.requireSame(obs.inputSource, for: key)
      inputSource = current
    }
    shortcut = key
    try el.validate(editing: true)
    let eligible = key?.traversesFocus == true ? el.text?.selection != nil : el.text?.caret != nil
    try demand(eligible && el.control.node.safeKeyboardLabels())
    let control = el.control
    let owner = control.window.owner
    guard !Self.sensitive(obs.window.title), !Self.sensitive(el.rawLabel ?? ""),
      desktopAvailable() else {
      throw Refusal.forbidden
    }
    switch key {
    case .newDocument:
      // Only NewDocument may resolve and invoke the verified menu command.
      throw Refusal.forbidden
    case .selectAll:
      guard !obs.restrictedWrite, el.selectable, el.insertionPoint != nil else {
        throw Refusal.stale
      }
      stroke = nil
      expected = nil
    case .document:
      guard let key, let value = el.value, let caret = el.insertionPoint else { throw Refusal.stale }
      try obs.checkDocumentEditor(el)
      expected = try key.selection(value, caret: caret)
      stroke = nil
    case .directed(let chord):
      guard try owner.validate().isActive,
        NSWorkspace.shared.frontmostApplication?.processIdentifier == owner.pid,
        control.node.read(kAXFocusedAttribute) as? Bool == true,
        try WindowLayer.visibility(WindowLayer.current(), pid: owner.pid, bounds: obs.window.rect)
          == .visible,
        CGPreflightPostEventAccess()
      else { throw Refusal.unavailable }
      guard let inputSource else { throw Refusal.forbidden }
      try demand(chord.directed)
      stroke = try chord.resolve(inputSource.layout)
      effect = try KeyEffect.prepare(chord, el, obs)
      expected = nil
    case .move(let right, let shift):
      guard !obs.restrictedWrite, el.selectable, el.text?.purpose == "typeText",
        let value = el.value, let caret = el.insertionPoint, let key,
        control.node.read(kAXFocusedAttribute) as? Bool == true,
        try owner.validate().isActive,
        NSWorkspace.shared.frontmostApplication?.processIdentifier == owner.pid,
        try WindowLayer.visibility(WindowLayer.current(), pid: owner.pid, bounds: obs.window.rect)
          == .visible,
        CGPreflightPostEventAccess()
      else { throw Refusal.unavailable }
      stroke = KeyStroke(code: CGKeyCode(right ? kVK_RightArrow : kVK_LeftArrow),
        flags: shift ? [.maskShift, .maskNumericPad] : [.maskNumericPad])
      expected = try key.selection(value, caret: caret)
    case nil:
      stroke = nil
      expected = nil
    }
    try Self.released(stroke?.code)
  }

  // AXSelectedText inserts the exact string without translating a key code.
  // Keep the focus, caret, sensitive-field and physical-key checks even under an IME.
  static func checkAXInsertion(_ el: ElementState, _ obs: Observation) throws {
    guard el.text?.purpose == "typeText", el.insertionPoint != nil else { throw Refusal.forbidden }
    try el.validate(editing: true)
    try demand(el.control.node.safeKeyboardLabels())
    guard !sensitive(obs.window.title), !sensitive(el.rawLabel ?? ""), desktopAvailable()
    else { throw Refusal.forbidden }
    try released(nil)
  }

  // AppKit advertises AXIdentifier on NSTextView but returns .failure for an
  // unset identifier. It is an extra veto, never evidence of an editable field.
  static func safeIdentifier(_ status: AXError, _ raw: CFTypeRef?, role: String?) throws -> Bool {
    if status == .failure && raw == nil && role == kAXTextAreaRole { return true }
    guard let value = try axValue((status, raw)) else { return true }
    guard let text = value as? String else { return false }
    return !sensitive(text)
  }

  static func sensitive(_ label: String) -> Bool {
    let normalized = label.lowercased().filter { $0.isLetter || $0.isNumber }
    return PixelControl.sensitive(label) || ["secret", "token", "apikey", "密钥"].contains {
      normalized.contains($0)
    }
  }

  static func released(_ code: CGKeyCode?) throws {
    for state in [CGEventSourceStateID.hidSystemState, .combinedSessionState] {
      let flags = CGEventSource.flagsState(state)
      guard
        flags.intersection([
          .maskCommand, .maskControl, .maskAlternate, .maskShift,
          .maskSecondaryFn, .maskAlphaShift,
        ]).isEmpty,
        code.map({ !CGEventSource.keyState(state, key: $0) }) ?? true
      else { throw UserBusy() }
    }
  }

  func check(_ el: ElementState, _ obs: Observation) throws {
    let current = try Self(shortcut, el, obs)
    try inputSource?.requireSame(current.inputSource, for: shortcut)
    guard current.stroke == stroke, expected == current.expected,
      effect == current.effect
    else { throw Refusal.stale }
  }
}
