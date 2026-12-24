import AppKit

// Only a known creation command is reviewable. No free-form title, key event,
// coordinate fallback or automatic retry is permitted.
struct NewDocument {
  let node: AXUIElement
  let role: String
  let label: String
  let focused: AXUIElement?

  static func matches(role: String, label: String, identifier: String? = nil) -> Bool {
    guard [kAXButtonRole, kAXMenuItemRole].contains(role) else { return false }
    if role == kAXMenuItemRole && ["New", "新建", "新增"].contains(label) {
      return identifier == "newDocument:"
    }
    return ["New Note", "New Document", "新建备忘录", "新建文稿", "新建文档", "新增備忘錄", "新增文件"]
      .contains(label)
  }

  init(_ anchor: ElementState, shortcut: Bool) throws {
    let control = anchor.control
    let window = control.window
    let app = AXUIElementCreateApplication(window.owner.pid)
    guard app.same(kAXFocusedWindowAttribute, window.ax) else { throw Refusal.stale }
    if shortcut {
      guard let focus = app.element(kAXFocusedUIElementAttribute),
        focus.belongs(to: window.owner.pid),
        try focus.subrole() != kAXSecureTextFieldSubrole,
        try focus.safeKeyboardLabels(),
        CFEqual(focus, window.ax) || focus.same(kAXWindowAttribute, window.ax),
        CFEqual(control.node, window.ax) || (CFEqual(focus, control.node) && anchor.enabled)
      else { throw Refusal.stale }
      focused = focus
      (node, label) = try Self.menuItem(app, pid: window.owner.pid)
      role = kAXMenuItemRole
    } else {
      guard anchor.pressed, let title = anchor.rawLabel,
        Self.matches(
          role: control.role, label: title,
          identifier: control.node.read(kAXIdentifierAttribute) as? String),
        control.node.same(kAXWindowAttribute, window.ax),
        try control.node.subrole() == nil
      else { throw Refusal.forbidden }
      focused = nil
      node = control.node
      role = control.role
      label = title
    }
    guard node.belongs(to: window.owner.pid), node.enabled(for: role),
      node.actions().contains(kAXPressAction)
    else { throw Refusal.forbidden }
  }

  // Cmd+N is a semantic AXPress on the exact menu item, never a keystroke.
  // Recheck this on capability lookup, prepare and commit, including under IMEs.
  static func menuCommand(_ anchor: ElementState, in obs: Observation) throws -> Self {
    guard !KeyboardPlan.sensitive(obs.window.title),
      !KeyboardPlan.sensitive(anchor.rawLabel ?? ""), desktopAvailable()
    else { throw Refusal.forbidden }
    try KeyboardPlan.released(nil)
    return try Self(anchor, shortcut: true)
  }

  private static func menuItem(_ app: AXUIElement, pid: pid_t) throws -> (AXUIElement, String) {
    guard let bar = app.element(kAXMenuBarAttribute), bar.belongs(to: pid),
      let menus = bar.read(kAXChildrenAttribute) as? [AXUIElement], menus.count <= 40
    else { throw Refusal.unavailable }
    let files = menus.filter { item in
      guard let name = item.read(kAXTitleAttribute) as? String else { return false }
      return ["File", "文件", "档案", "檔案"].contains(name)
    }
    guard files.count == 1, let file = files.first, file.belongs(to: pid),
      let children = file.read(kAXChildrenAttribute) as? [AXUIElement], children.count == 1,
      let menu = children.first, menu.belongs(to: pid),
      menu.read(kAXRoleAttribute) as? String == kAXMenuRole,
      let items = menu.read(kAXChildrenAttribute) as? [AXUIElement], items.count <= 128
    else { throw Refusal.forbidden }
    let candidates = items.filter { item in
      guard let key = item.read(kAXMenuItemCmdCharAttribute) as? String,
        ["n", "N"].contains(key),
        let mods = item.read(kAXMenuItemCmdModifiersAttribute) as? NSNumber,
        CFGetTypeID(mods) != CFBooleanGetTypeID(), mods == 0
      else { return false }
      return true
    }
    guard candidates.count == 1, let item = candidates.first, item.belongs(to: pid),
      item.read(kAXRoleAttribute) as? String == kAXMenuItemRole,
      let name = item.read(kAXTitleAttribute) as? String,
      matches(
        role: kAXMenuItemRole, label: name, identifier: item.read(kAXIdentifierAttribute) as? String
      )
    else { throw Refusal.forbidden }
    return (item, name)
  }

  func check(_ current: NewDocument) throws {
    if let focused {
      guard let latest = current.focused, CFEqual(focused, latest) else { throw Refusal.stale }
    }
    guard CFEqual(node, current.node), role == current.role, label == current.label
    else { throw Refusal.stale }
  }

  static func changed(newWindow: Bool, before: String?, after: String?) -> Bool {
    if newWindow { return true }
    guard let before, let after, !before.isEmpty, !after.isEmpty else { return false }
    return before != after
  }

  static func unambiguous(newWindow: Bool, additions: Int) -> Bool {
    additions == (newWindow ? 1 : 0)
  }

  func send(in observation: Observation, activity: Int, beforeSend: () throws -> Void,
            check: () throws -> Void) throws
    -> CreatedEditor?
  {
    let window = observation.window.window
    let app = AXUIElementCreateApplication(window.owner.pid)
    guard let previous = app.read(kAXWindowsAttribute) as? [AXUIElement],
      previous.contains(where: { CFEqual($0, window.ax) })
    else { throw Refusal.stale }
    let priorDocument = try window.ax.checkedRead(kAXDocumentAttribute) as? String
    let priorRows = priorDocument == nil ? DocumentRows.before(observation) : nil
    try beforeSend()
    // AX can report a transport failure after the target has already created
    // the document. Never press twice. Require the same independent proof.
    let reply = AXUIElementPerformAction(node, kAXPressAction as CFString)
    guard reply == .success || reply == .failure || reply == .cannotComplete else { return nil }
    let until = ContinuousClock.now + .milliseconds(1200)
    repeat {
      try check()
      if let focused = app.element(kAXFocusedWindowAttribute),
        let editor = app.element(kAXFocusedUIElementAttribute),
        focused.belongs(to: window.owner.pid),
        let created = try? CreatedEditor(
          window: WindowIdentity(WindowRef(owner: window.owner, ax: focused)), editor: editor,
          activity: activity, revision: observation.revision,
          rows: CFEqual(focused, window.ax) ? priorRows?.inserted(in: window) : nil),
        created.current(activity),
        (CFEqual(focused, window.ax) || !previous.contains(where: { CFEqual($0, focused) })),
        Self.changed(
          newWindow: !CFEqual(focused, window.ax), before: priorDocument,
          after: created.document) || (created.document == nil && created.rows != nil)
      {
        guard let windows = app.read(kAXWindowsAttribute) as? [AXUIElement],
          windows.contains(where: { CFEqual($0, focused) })
        else { return nil }
        let additions = windows.filter { candidate in
          !previous.contains(where: { CFEqual($0, candidate) })
        }
        guard Self.unambiguous(newWindow: !CFEqual(focused, window.ax), additions: additions.count)
        else { return nil }
        try check()
        return created
      }
      Thread.sleep(forTimeInterval: 0.04)
    } while .now < until
    return nil
  }
}

// Kept within one Desktop lease. Only the element reference reaches the Host.
struct CreatedEditor {
  let window: WindowIdentity
  let editor: AXUIElement
  let activity: Int
  let revision: [String: Int]
  let document: String?
  let rows: DocumentRows?
  let expires = ContinuousClock.now + .seconds(60)

  init(window: WindowIdentity, editor: AXUIElement, activity: Int, revision: [String: Int],
       rows: DocumentRows?) throws {
    self.window = window
    self.editor = editor
    self.activity = activity
    self.revision = revision
    self.rows = rows
    document = try window.window.ax.checkedRead(kAXDocumentAttribute) as? String
  }

  static func unchanged(_ original: Int, current: Int, approvalClick: Bool) -> Bool {
    current >= original && current - original == (approvalClick ? 1 : 0)
  }

  func current(_ activity: Int, approvalClick: Bool = false) -> Bool {
    let w = window.window
    let app = AXUIElementCreateApplication(w.owner.pid)
    var writable = DarwinBoolean(false)
    do {
      guard try w.ax.checkedRead(kAXDocumentAttribute) as? String == document,
        rows?.current(in: w) != false else { return false }
    } catch { return false }
    return .now < expires && (try? window.check()) != nil
      && Self.unchanged(self.activity, current: activity, approvalClick: approvalClick)
      && app.same(kAXFocusedWindowAttribute, w.ax)
      && app.same(kAXFocusedUIElementAttribute, editor)
      && editor.belongs(to: w.owner.pid) && editor.same(kAXWindowAttribute, w.ax)
      && editor.read(kAXRoleAttribute) as? String == kAXTextAreaRole
      && (try? editor.subrole() != kAXSecureTextFieldSubrole) == true
      && editor.enabled(for: kAXTextAreaRole)
      && Control(window: w, node: editor, role: kAXTextAreaRole, depth: 0).textAreaValue == ""
      && AXUIElementIsAttributeSettable(editor, kAXValueAttribute as CFString, &writable) == .success
      && writable.boolValue
  }

  func matches(_ state: ElementState, _ revision: [String: Int]) -> Bool {
    CFEqual(editor, state.control.node) && CFEqual(window.window.ax, state.control.window.ax)
      && state.value == "" && state.enabled && state.control.role == kAXTextAreaRole
      && self.revision["grantRevision"] == revision["grantRevision"]
      && self.revision["controlEpoch"] == revision["controlEpoch"]
  }
}
