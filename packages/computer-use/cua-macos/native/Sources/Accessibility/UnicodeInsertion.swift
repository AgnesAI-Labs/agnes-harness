import AppKit
import Carbon

// Prepare the entire edit before the first down. A later failure cannot
// turn an already delivered prefix into a retryable refusal.
enum UnicodeInsertion {
  static let maxUnits = 20

  static func encode(_ units: [UniChar], on event: CGEvent) throws {
    try demand((1...maxUnits).contains(units.count))
    event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    var copy = [UniChar](repeating: 0, count: maxUnits)
    var length = 0
    event.keyboardGetUnicodeString(maxStringLength: maxUnits, actualStringLength: &length,
      unicodeString: &copy)
    try demand(length == units.count && copy.prefix(length).elementsEqual(units))
  }

  static func chunks(_ content: String) throws -> [String] {
    try TextWrite.validate(content)
    var parts = [String]()
    var part = ""
    for character in content {
      let size = character.utf16.count
      try demand(size <= maxUnits)
      if part.utf16.count + size > maxUnits {
        parts.append(part)
        part = ""
      }
      part.append(character)
    }
    parts.append(part)
    return parts
  }

  struct State {
    let value: String
    let caret: Int

    func inserting(_ text: String) throws -> State {
      try State(value: TextWrite.inserting(text, into: value, at: caret, multiline: true),
        caret: caret + text.utf16.count)
    }
  }

  static func apply(_ content: String, to original: State,
    send: (State, [UInt16]) throws -> KeyGuardian.Result,
    verify: (State) -> Bool
  ) -> KeyGuardian.Result {
    var prior = original
    var failure = KeyGuardian.Result.refused
    do {
      let expected = try original.inserting(content)
      let parts = try chunks(content)
      // A prefix can join the existing suffix into one grapheme even when
      // the final edit is valid. Check every intermediate caret before send.
      if parts.count > 1 {
        var preview = original
        for part in parts { preview = try preview.inserting(part) }
        guard preview.caret == expected.caret, TextWrite.matches(preview.value, expected.value)
        else { return .refused }
      }
      for (index, part) in parts.enumerated() {
        let next = try index == parts.count - 1 ? expected : prior.inserting(part)
        switch try send(prior, Array(part.utf16)) {
        case .refused: return failure
        case .isolated: return .isolated
        case .interrupted: return .interrupted
        case .completed: failure = .interrupted
        }
        guard verify(next) else { return .interrupted }
        prior = next
      }
      return .completed
    } catch { return failure }
  }
}

extension Observation {
  func checkUnicodeTarget(_ el: ElementState) throws {
    guard inputLayout != nil else { throw Refusal.unavailable }
    guard complete, visual == nil, !restrictedWrite, submission == nil,
      el.control.role == kAXTextAreaRole, el.text?.unicodeOnly == true,
      el.insertionPoint != nil, context.window == window.window.ax, context.focus == el.control.node,
      !KeyboardPlan.sensitive(window.title), !elements.contains(where: { $0.control.role == "AXWebArea" }),
      CGPreflightPostEventAccess()
    else { throw Refusal.forbidden }
    try checkDocumentFocus(el)
    try KeyboardPlan.released(CGKeyCode(kVK_Space))
  }
}

extension InputContext {
  func sendUnicode(_ content: String, into el: ElementState, action id: String,
    activity: Int, beforeSend: () throws -> Void
  ) -> KeyGuardian.Result {
    guard !Thread.isMainThread, let value = el.value, let caret = el.insertionPoint,
      let marker = fence.pressMarker, let keyboard else { return .refused }
    let owner = KeyGuardian.Owner(lease: lease, action: id, epoch: epoch)
    let process = el.control.window.owner
    let live = {
      deadline > .now && process.isCurrent && fence.holding(owner, activity: activity)
    }
    func check(_ state: UnicodeInsertion.State) throws {
      try demand(live() && desktopAvailable() && Permissions.accessibilityGranted)
      try keyboard.layout.requireSame(KeyboardLayout.current())
      try observation.window.check()
      try observation.checkTreePath(el)
      let now = ElementState(el.control)
      guard let actual = now.value, TextWrite.matches(actual, state.value),
        now.insertionPoint == state.caret, now.text?.document == el.text?.document,
        now.rawLabel == el.rawLabel, now.frame == el.frame
      else { throw Refusal.stale }
      try observation.checkUnicodeTarget(now)
    }
    let result = UnicodeInsertion.apply(content, to: .init(value: value, caret: caret),
      send: { prior, units in
        try demand(live())
        if prior.caret == caret { try beforeSend() }
        try fence.checkDispatch(lease, epoch: epoch, action: id, activity: activity)
        let space = KeyStroke(code: CGKeyCode(kVK_Space), flags: [])
        return try space.send(to: process, in: fence, owner: owner, marker: marker,
          units: units, alive: live, ready: { (try? check(prior)) != nil })
      },
      verify: { next in
        PasteConsumption.wait(deadline: deadline, live: live) {
          (try? check(next)) != nil
        } == .completed
      })
    if result == .interrupted { fence.takeover() }
    return result
  }
}
