import AppKit

extension Observation {
  // A writable field by itself says nothing about submission. Restrict the
  // signed local-document choice to a verified new editor or an unambiguous
  // file document. Never interpret a label as proof of a local draft.
  func pasteCode(_ el: ElementState, activity: Int) throws -> CGKeyCode {
    let control = el.control
    let owner = control.window.owner
    guard allowsPaste, submission == nil, control.role == kAXTextAreaRole, el.text?.purpose != nil,
      el.insertionPoint != nil, el.insertionPoint == control.insertionPoint,
      context.window == control.window.ax, context.focus == control.node,
      control.node.read(kAXFocusedAttribute) as? Bool == true,
      try owner.validate().isActive,
      NSWorkspace.shared.frontmostApplication?.processIdentifier == owner.pid,
      try WindowLayer.visibility(WindowLayer.current(), pid: owner.pid, bounds: window.rect)
        == .visible,
      CGPreflightPostEventAccess()
    else { throw Refusal.unavailable }
    if restrictedWrite {
      guard let editor, editor.matches(el, revision), editor.current(activity) else {
        throw Refusal.stale
      }
    } else {
      guard complete, let raw = el.text?.document,
        let url = URL(string: String(decoding: raw, as: UTF16.self)),
        url.isFileURL, (url.host ?? "").isEmpty, url.path.hasPrefix("/"),
        elements.filter({ $0.control.role == kAXTextAreaRole }).count == 1,
        !elements.contains(where: {
          [kAXTextFieldRole, "AXWebArea", kAXSheetRole].contains($0.control.role)
            || ($0.control.role == kAXButtonRole && $0.enabled
              && (try? $0.control.node.subrole()) == nil)
        })
      else { throw Refusal.forbidden }
    }
    try context.check(control.window)
    let layout = try KeyboardPlan(nil, el, self).layout
    let code = try layout.commandCode("v")
    try KeyboardPlan.released(code)
    return code
  }
}

extension InputContext {
  func paste(
    _ content: String, into el: ElementState, action id: String,
    validate: () throws -> Void
  ) throws -> KeyGuardian.Result {
    guard !Thread.isMainThread, let value = el.value, let caret = el.insertionPoint,
      let marker = fence.pressMarker
    else { throw Refusal.forbidden }
    let expected = try TextWrite.inserting(content, into: value, at: caret, multiline: true)
    let selection = NSRange(location: caret + content.utf16.count, length: 0)
    let code = try observation.pasteCode(el, activity: activity)
    let owner = KeyGuardian.Owner(lease: lease, action: id, epoch: epoch)
    let target = el.control.window.owner
    let paste = KeyStroke(code: code, flags: .maskCommand)
    let clipboard = try ClipboardWatch.start()
    let live = {
      deadline > .now && target.isCurrent && fence.holding(owner, activity: activity)
    }
    var result = KeyGuardian.Result.refused
    do {
      try clipboard.begin(content) {
        try validate()
        guard Clipboard.permitted, live() else { throw Refusal.forbidden }
      }
      try validate()
      result = try paste.send(to: target, in: fence, owner: owner, marker: marker,
        alive: live, ready: {
          Clipboard.permitted && target.isCurrent && desktopAvailable()
            && Permissions.probe().ready
            && NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid
            && (try? el.validate(editing: true)) != nil
            && el.control.node.read(kAXFocusedAttribute) as? Bool == true
            && (try? KeyboardLayout.current()) == observation.inputLayout && clipboard.owned()
        })
      if result == .completed {
        // Verify that the original editor consumed the paste.
        // Poll only the original document. No second command, even on timeout.
        result = PasteConsumption.wait(deadline: deadline, live: { live() && clipboard.owned() }) {
          guard Clipboard.permitted, desktopAvailable(), Permissions.probe().ready,
            NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid,
            (try? observation.context.check(el.control.window)) != nil,
            (try? observation.window.check()) != nil, live()
          else { throw Refusal.stale }
          guard let after = try? el.control.readEditor(expected: expected, selection: selection)
          else { return false }
          return after.document == el.text?.document
        }
      }
    } catch {
      // Validation failed before dispatch. Cleanup still runs after revocation.
      result = .refused
    }
    switch clipboard.finish() {
    case .failed: return .isolated
    case .superseded:
      fence.takeover()
      return result == .completed ? .interrupted : result
    case .restored: return result == .completed && !live() ? .interrupted : result
    }
  }
}

// This phase has no dispatch callback. A timeout, lost ownership or
// revocation leaves the original write unresolved.
enum PasteConsumption {
  static func wait(
    deadline: ContinuousClock.Instant, live: () -> Bool, read: () throws -> Bool
  ) -> KeyGuardian.Result {
    let until = min(deadline, .now + .milliseconds(500))
    while .now < until && live() {
      guard .now < until else { break }
      do {
        if try read() { return live() && .now < until ? .completed : .interrupted }
      } catch { break }
      Thread.sleep(forTimeInterval: 0.015)
    }
    return .interrupted
  }
}
