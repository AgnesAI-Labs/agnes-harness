import AppKit

// Verify the UI effect on the original control and compare UTF-16 exactly,
// including normalization.
enum KeyEffect: Equatable {
  case edit(String, NSRange)
  case vertical(caret: Int, down: Bool, shift: Bool)
  case scroll(String, NSRange)
  case focus(AXUIElement)

  static func editor(_ chord: KeyChord, value: String, caret: Int) throws -> Self {
    guard chord.directed, chord.route == .editor else { throw Refusal.forbidden }
    let start = try TextWrite.range(CFRange(location: caret, length: 0), in: value)
    let shift = chord.flags.contains(.maskShift)
    switch chord.key {
    case "Space":
      return .edit(
        try TextWrite.inserting(" ", into: value, at: caret),
        NSRange(location: caret + 1, length: 0))
    case "Backspace", "Delete":
      let move = Shortcut.move(right: chord.key == "Delete", shift: true)
      let range = try move.selection(value, caret: caret)
      let result = (value as NSString).replacingCharacters(in: range, with: "")
      return .edit(
        result, try TextWrite.range(CFRange(location: range.location, length: 0), in: result))
    case "ArrowUp", "ArrowDown":
      try demand(chord.flags.subtracting(.maskShift).isEmpty)
      let down = chord.key == "ArrowDown"
      guard down ? caret < value.utf16.count : caret > 0 else { throw Refusal.stale }
      return .vertical(caret: caret, down: down, shift: shift)
    case "ArrowLeft", "ArrowRight", "b", "f":
      let right = chord.key == "ArrowRight" || chord.key == "f"
      let destination: Int
      if chord.flags.contains(.maskAlternate) {
        destination = NSAttributedString(string: value).nextWord(from: caret, forward: right)
      } else if chord.flags.contains(.maskCommand) {
        var line = 0
        var end = 0
        (value as NSString).getLineStart(&line, end: nil, contentsEnd: &end, for: start)
        destination = right ? end : line
      } else {
        let move = Shortcut.move(right: right, shift: shift)
        return .edit(value, try move.selection(value, caret: caret))
      }
      guard destination != caret else { throw Refusal.stale }
      let range = CFRange(
        location: shift ? min(caret, destination) : destination,
        length: shift ? abs(caret - destination) : 0)
      return .edit(value, try TextWrite.range(range, in: value))
    default: throw Refusal.forbidden
    }
  }

  func matches(before: String, after: String, selection: NSRange, visible: NSRange? = nil) -> Bool {
    switch self {
    case .edit(let value, let range):
      return TextWrite.matches(after, value) && selection == range
    case .vertical(let caret, let down, let shift):
      guard TextWrite.matches(after, before),
        (try? TextWrite.range(
          CFRange(location: selection.location, length: selection.length),
          in: after)) != nil
      else { return false }
      let destination = down ? NSMaxRange(selection) : selection.location
      guard down ? destination > caret : destination < caret else { return false }
      if shift {
        guard (down ? selection.location : NSMaxRange(selection)) == caret else { return false }
      } else if selection.length != 0 {
        return false
      }
      // A jump farther in the same direction is not a single line move.
      // Wrapped lines cannot be verified from the string alone.
      let text = after as NSString
      let origin = text.lineRange(for: NSRange(location: caret, length: 0))
      let target = text.lineRange(for: NSRange(location: destination, length: 0))
      if target == origin { return destination == (down ? text.length : 0) }
      return down ? NSMaxRange(origin) == target.location : NSMaxRange(target) == origin.location
    case .scroll(let key, let old):
      guard TextWrite.matches(after, before), let visible else { return false }
      switch key {
      case "Home": return visible.location == 0 && old.location > 0
      case "End":
        return NSMaxRange(visible) == after.utf16.count && NSMaxRange(old) < after.utf16.count
      case "PageUp": return visible.location < old.location
      case "PageDown": return NSMaxRange(visible) > NSMaxRange(old)
      default: return false
      }
    case .focus: return false
    }
  }

  private static func visibleRange(_ el: ElementState) throws -> NSRange {
    var range = CFRange()
    guard let value = el.value,
      let raw = try el.control.node.checkedRead(kAXVisibleCharacterRangeAttribute),
      CFGetTypeID(raw) == AXValueGetTypeID(), AXValueGetValue(raw as! AXValue, .cfRange, &range),
      range.length > 0
    else { throw Refusal.unavailable }
    return try TextWrite.range(range, in: value)
  }

  static func prepare(_ chord: KeyChord, _ el: ElementState, _ obs: Observation) throws -> Self {
    guard chord.isCandidate, obs.complete, obs.visual == nil, !obs.restrictedWrite,
      obs.submission == nil,
      el.catalog.command == nil,
      obs.context.window == el.control.window.ax, obs.context.focus == el.control.node
    else { throw Refusal.forbidden }
    try obs.context.check(el.control.window)
    if chord.route == .focus {
      // With two plain fields both Tab directions have one possible peer.
      let fields = obs.elements.filter { $0.control.role == kAXTextFieldRole }
      guard fields.count == 2, fields.contains(where: { $0.id == el.id }),
        let peer = fields.first(where: { $0.id != el.id }),
        peer.enabled, peer.text != nil, peer.control.node != el.control.node,
        try peer.control.node.safeKeyboardLabels(),
        !obs.elements.contains(where: {
          [kAXSheetRole, "AXWebArea", kAXTextAreaRole].contains($0.control.role)
        })
      else { throw Refusal.forbidden }
      try peer.validate(editing: true)
      try obs.checkTreePath(peer)
      return .focus(peer.control.node)
    }
    guard let value = el.value, let caret = el.insertionPoint else { throw Refusal.stale }
    try obs.checkDocumentEditor(el)
    if chord.route == .scroll {
      let range = try visibleRange(el)
      let up = ["Home", "PageUp"].contains(chord.key)
      guard up ? range.location > 0 : NSMaxRange(range) < value.utf16.count else {
        throw Refusal.stale
      }
      return .scroll(chord.key, range)
    }
    return try editor(chord, value: value, caret: caret)
  }

  func verify(_ el: ElementState, _ obs: Observation) throws -> Bool {
    try obs.checkTreePath(el)
    if case .focus(let node) = self {
      let context = AXContext(el.control.window)
      guard context.window == el.control.window.ax, context.focus == node,
        let peer = obs.elements.first(where: { $0.control.node == node }),
        try node.safeKeyboardLabels(), node.read(kAXFocusedAttribute) as? Bool == true
      else { return false }
      try obs.checkTreePath(peer)
      try peer.validate()
      try el.validate()
      try context.check(el.control.window)
      return true
    }
    try obs.context.check(el.control.window)
    let now = ElementState(el.control)
    try obs.checkDocumentFocus(now)
    guard let before = el.value, let after = now.value, let selection = now.text?.selection,
      now.text?.document == el.text?.document, now.text?.focus == el.control.node,
      now.text?.window == el.control.window.ax
    else { return false }
    if case .scroll = self {
      guard selection == el.text?.selection else { return false }
      return try matches(
        before: before, after: after, selection: selection, visible: Self.visibleRange(now))
    }
    return matches(before: before, after: after, selection: selection)
  }
}
