import AppKit

// A file URL is AX evidence only. Never resolve it, open the file, or
// disclose the document name to the caller.
enum DocumentNavigation {
  // One AX setter is the commit boundary. Only pre-commit failures
  // prove not_sent. Loss of evidence after it retires input until review.
  static func apply(
    fence: SessionFence, owner: KeyGuardian.Owner, activity: Int,
    write: (() throws -> Void) throws -> Void, verify: () throws -> Void
  ) -> KeyGuardian.Result {
    var dispatched = false
    do {
      try write {
        guard !dispatched, fence.holding(owner, activity: activity) else { throw Refusal.stale }
        dispatched = true
      }
      guard dispatched else { return .refused }
      try demand(fence.holding(owner, activity: activity))
      try verify()
      try demand(fence.holding(owner, activity: activity))
      return .completed
    } catch {
      guard dispatched else { return .refused }
      fence.takeover()
      return .interrupted
    }
  }

  static func accepts(_ document: [UInt16]?, roles: [String]) -> Bool {
    guard let document else { return false }
    let raw = String(decoding: document, as: UTF16.self)
    guard raw.hasPrefix("file:///"), !raw.hasPrefix("file:////"),
      let url = URL(string: raw, encodingInvalidCharacters: false),
      url.isFileURL, (url.host ?? "").isEmpty, url.query == nil, url.fragment == nil,
      url.path.count > 1, !url.hasDirectoryPath, !url.path.contains("\0"),
      !url.path.hasPrefix("//"), !url.path.split(separator: "/").contains(".."),
      roles.filter({ $0 == kAXTextAreaRole }).count == 1
    else { return false }
    return !roles.contains {
      [
        kAXTextFieldRole, kAXComboBoxRole, "AXWebArea", kAXSheetRole,
        kAXButtonRole,
      ].contains($0)
    }
  }
}

extension Observation {
  // Exclude only standard window chrome. An unknown button is ambiguous.
  private func documentRoles() -> [String] {
    elements.compactMap { el in
      let control = el.control
      if control.role == kAXButtonRole, let subrole = try? control.node.subrole(),
        [
          kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole,
          kAXFullScreenButtonSubrole,
        ].contains(subrole)
      {
        return nil
      }
      return control.role
    }
  }

  func checkDocumentEditor(_ el: ElementState) throws {
    let control = el.control
    guard complete, visual == nil, !restrictedWrite, submission == nil, el.selectable,
      control.role == kAXTextAreaRole, el.text?.purpose == "typeText", el.catalog.command == nil,
      el.insertionPoint == control.insertionPoint, context.window == control.window.ax,
      context.focus == control.node,
      DocumentNavigation.accepts(el.text?.document, roles: documentRoles())
    else { throw Refusal.forbidden }
    try checkDocumentFocus(el)
  }

  func checkDocumentFocus(_ el: ElementState) throws {
    let control = el.control
    let owner = control.window.owner
    try context.check(control.window)
    guard let count = try control.node.checkedRead(kAXNumberOfCharactersAttribute) as? NSNumber,
      CFGetTypeID(count) == CFNumberGetTypeID(), Int(exactly: count) == el.value?.utf16.count,
      control.window.ax == window.window.ax,
      control.node.same(kAXWindowAttribute, window.window.ax),
      control.node.read(kAXFocusedAttribute) as? Bool == true,
      try owner.validate().isActive,
      NSWorkspace.shared.frontmostApplication?.processIdentifier == owner.pid,
      try WindowLayer.visibility(WindowLayer.current(), pid: owner.pid, bounds: window.rect)
        == .visible
    else { throw Refusal.stale }
  }
}

extension KeyboardPlan {
  // Use the exact range setter, as for Select All. Raw Command events
  // could invoke app-defined commands or follow focus to another window.
  func navigate(
    _ el: ElementState, plan: InputContext, action: String, activity: Int,
    beforeSend: () throws -> Void
  ) -> KeyGuardian.Result {
    guard shortcut?.navigatesDocument == true, let expected, let value = el.value,
      let document = el.text?.document, let caret = el.insertionPoint
    else { return .refused }
    let obs = plan.observation
    let owner = KeyGuardian.Owner(lease: plan.lease, action: action, epoch: plan.epoch)
    return DocumentNavigation.apply(fence: plan.fence, owner: owner, activity: activity) { commit in
      var range = CFRange(location: expected.location, length: expected.length)
      guard let payload = AXValueCreate(.cfRange, &range) else { throw Refusal.unavailable }
      try el.control.node.write(kAXSelectedTextRangeAttribute, payload) {
        // Recheck the full editor topology once at commit. A newly added
        // field or sheet need not have changed the original ancestor path.
        let latest = try obs.window.window.snapshotResult(depth: obs.depth, limit: obs.limit) {
          try plan.fence.check(plan.lease, plan.epoch)
        }
        guard latest.complete,
          latest.controls.map({ $0.identity }) == obs.elements.map({ $0.control.identity })
        else { throw Refusal.stale }
        try beforeSend()
        let before = try el.control.readEditor(
          expected: value, selection: NSRange(location: caret, length: 0))
        try demand(before.document == document)
        try obs.context.check(el.control.window)
        try Self.released(nil)
        try demand(desktopAvailable() && plan.deadline > .now)
        try commit()
      }
    } verify: {
      try obs.window.check()
      try obs.checkTreePath(el)
      try obs.checkDocumentFocus(el)
      let now = try el.control.readEditor(expected: value, selection: expected)
      try Self.released(nil)
      try demand(now.document == document && desktopAvailable() && plan.deadline > .now)
    }
  }
}
