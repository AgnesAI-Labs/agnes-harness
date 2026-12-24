import ApplicationServices
import Foundation

// Keep focus and document evidence local. A background AXValue setter can
// address an unfocused field, but must never follow focus to another field.
struct TextContext {
  let window: AXUIElement
  let focus: AXUIElement
  let document: [UInt16]?
  let selection: NSRange?
  let purpose: String?
  // Keep a Unicode-only editor out of the AX keyboard and clipboard paths.
  var unicodeOnly = false
  var edit: String? { unicodeOnly ? "typeText" : purpose }

  var caret: Int? {
    guard let selection, selection.length == 0 else { return nil }
    return selection.location
  }

  func check(_ latest: TextContext?) throws {
    guard let latest, CFEqual(window, latest.window), CFEqual(focus, latest.focus),
      selection == latest.selection, purpose == latest.purpose, document == latest.document,
      unicodeOnly == latest.unicodeOnly
    else { throw Refusal.stale }
  }
}

extension TextContext {
  init(_ control: Control, value: String) throws {
    let node = control.node
    let owner = control.window
    let app = AXUIElementCreateApplication(owner.owner.pid)
    guard let window = app.element(kAXFocusedWindowAttribute),
      let focus = app.element(kAXFocusedUIElementAttribute),
      window.belongs(to: owner.owner.pid), focus.belongs(to: owner.owner.pid)
    else { throw Refusal.stale }
    self.window = window
    self.focus = focus
    let raw = try owner.ax.checkedRead(kAXDocumentAttribute)
    guard raw == nil || raw is String else { throw Refusal.stale }
    document = ((raw as? String) ?? control.noteIdentifier).map { Array($0.utf16) }
    let focused = CFEqual(focus, node) && CFEqual(window, owner.ax)
    guard !CFEqual(focus, node) || focused else { throw Refusal.stale }
    selection = focused ? try control.selectedRange(in: value) : nil
    let action = value.isEmpty ? "setValue" : "typeText"
    let attribute = value.isEmpty ? kAXValueAttribute : kAXSelectedTextAttribute
    var writable = DarwinBoolean(false)
    guard TextWrite.allowed(role: control.role, subrole: nil, value: value, action: action),
      value.isEmpty || (focused && selection?.length == 0)
    else {
      purpose = nil
      return
    }
    let status = AXUIElementIsAttributeSettable(node, attribute as CFString, &writable)
    purpose = status == .success && writable.boolValue ? action : nil
    // Only an explicit negative setter probe can select the second route.
    // A timeout, a failed write or missing editability evidence cannot.
    if action == "typeText", Self.unavailableSetter(status, writable: writable.boolValue) {
      unicodeOnly = node.writable(kAXValueAttribute)
    }
  }

  static func unavailableSetter(_ status: AXError, writable: Bool) -> Bool {
    status == .attributeUnsupported || (status == .success && !writable)
  }
}

extension Control {
  static func isNoteIdentifier(_ id: String) -> Bool {
    id.utf8.count == 45 && id.hasPrefix("Note[id=") && id.hasSuffix("]")
      && UUID(uuidString: String(id.dropFirst(8).dropLast())) != nil
  }

  // System Notes uses a document-specific AXIdentifier on its body view.
  // Keep it local and bind the text context even when AXDocument is absent.
  var noteIdentifier: String? {
    let owner = window.owner
    guard role == kAXTextAreaRole, owner.bundle == "com.apple.Notes",
      owner.location.path == "/System/Applications/Notes.app", owner.isCurrent,
      node.belongs(to: owner.pid), node.same(kAXWindowAttribute, window.ax),
      node.read(kAXRoleAttribute) as? String == kAXTextAreaRole,
      let id = node.read(kAXIdentifierAttribute) as? String, Self.isNoteIdentifier(id)
    else { return nil }
    return id
  }

  func plainTextField(label: String) throws -> Bool {
    try node.subrole() == nil && !KeyboardPlan.sensitive(label)
      && node.safeKeyboardLabels(noteIdentifier: noteIdentifier)
  }

  func selectedRange(in value: String) throws -> NSRange {
    func decode(_ raw: CFTypeRef?) throws -> NSRange {
      var range = CFRange()
      guard let raw, CFGetTypeID(raw) == AXValueGetTypeID(),
        AXValueGetValue(raw as! AXValue, .cfRange, &range)
      else { throw Refusal.stale }
      return try TextWrite.range(range, in: value)
    }
    let range = try decode(node.checkedRead(kAXSelectedTextRangeAttribute))
    if let raw = try node.checkedRead(kAXSelectedTextRangesAttribute) {
      guard let ranges = raw as? [CFTypeRef], ranges.count == 1,
        try decode(ranges[0]) == range
      else { throw Refusal.stale }
    }
    return range
  }
}
