import AppKit

// Only a known creation command is reviewable. Never retry an AX command
// as a keystroke, or infer creation from the key equivalent alone.
struct NewDocument {
  let node: AXUIElement
  let role: String
  let label: String
  let focused: AXUIElement?
  private let windows: DocumentWindows<AXUIElement>
  private let original: OriginalEditor?

  static func matches(role: String, label: String, identifier: String? = nil) -> Bool {
    guard [kAXButtonRole, kAXMenuItemRole].contains(role) else { return false }
    if role == kAXMenuItemRole && ["New", "新建", "新增"].contains(label) {
      return identifier == "newDocument:"
    }
    return ["New Note", "New Document", "新建备忘录", "新建文稿", "新建文档", "新增備忘錄", "新增文件"]
      .contains(label)
  }

  init(_ anchor: ElementState, shortcut: Bool, budget: AXReadBudget = AXReadBudget()) throws {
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
        CFEqual(focus, control.node), CFEqual(focus, window.ax) || anchor.enabled
      else { throw Refusal.stale }
      focused = focus
      original = try OriginalEditor(anchor)
      (node, label) = try Self.menuItem(window, budget: budget)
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
      original = nil
      node = control.node
      role = control.role
      label = title
    }
    guard node.belongs(to: window.owner.pid), node.enabled(for: role),
      node.actions().contains(kAXPressAction)
    else { throw Refusal.forbidden }
    windows = try DocumentWindows.read(window, budget: budget)
    guard windows.focused == window.ax else { throw Refusal.stale }
  }

  // The menu route is a semantic AXPress on the exact menu item.
  // Recheck this on capability lookup, prepare and commit, including under IMEs.
  static func menuCommand(_ anchor: ElementState, in obs: Observation, budget: AXReadBudget) throws -> Self {
    guard !KeyboardPlan.sensitive(obs.window.title),
      !KeyboardPlan.sensitive(anchor.rawLabel ?? ""), desktopAvailable()
    else { throw Refusal.forbidden }
    try KeyboardPlan.released(nil)
    return try Self(anchor, shortcut: true, budget: budget)
  }

  private static func menuItem(_ window: WindowRef, budget: AXReadBudget) throws -> (AXUIElement, String) {
    let scope = try window.validateTreeRoot(includeMenus: true, budget: budget)
    let item = try scope.pressableCommand("n", in: window, budget: budget)
    // Cmd+N can create other kinds of content. Independently check the approved consequence.
    guard let name = try item.checkedRead(kAXTitleAttribute, budget: budget) as? String,
      try matches(role: kAXMenuItemRole, label: name,
        identifier: item.checkedRead(kAXIdentifierAttribute, budget: budget) as? String),
      try window.validateTreeRoot(includeMenus: true, budget: budget) == scope
    else { throw Refusal.forbidden }
    return (item, name)
  }

  func check(_ current: NewDocument) throws {
    if let focused {
      guard let latest = current.focused, CFEqual(focused, latest) else { throw Refusal.stale }
    }
    guard CFEqual(node, current.node), role == current.role, label == current.label,
      windows == current.windows
    else { throw Refusal.stale }
  }

  static func changed(newWindow: Bool, before: String?, after: String?) -> Bool {
    guard [before, after].compactMap({ $0 }).allSatisfy({
      !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }) else { return false }
    guard let before, let after else { return newWindow }
    return before != after
  }

  static func unambiguous(newWindow: Bool, additions: Int) -> Bool {
    additions == (newWindow ? 1 : 0)
  }

  func send(in observation: Observation, activity: Int, deadline: ContinuousClock.Instant,
            beforeSend: () throws -> Void,
            check: @escaping () throws -> Void) throws
    -> CreatedEditor?
  {
    // A truncated observation cannot establish that its only visible
    // table is the only document collection. Still allow a distinct new
    // window or document identity, with independent original text evidence.
    let priorRows = windows.document == nil && (focused == nil || observation.complete)
      ? DocumentRows.before(observation) : nil
    try beforeSend()
    // AX can report a transport failure after the target has already created
    // the document. Never press twice. Require the same independent proof.
    let reply = AXUIElementPerformAction(node, kAXPressAction as CFString)
    guard reply == .success || reply == .failure || reply == .cannotComplete else { return nil }
    return try Self.readback(in: observation, activity: activity, deadline: deadline, windows: windows,
      original: original, priorRows: priorRows, check: check)
  }

  static func sendDirected(_ input: InputDispatch, anchor: ElementState) throws
    -> (KeyGuardian.Result, CreatedEditor?)
  {
    guard let original = try OriginalEditor(anchor) else { throw Refusal.forbidden }
    var editor: CreatedEditor?
    let result = try KeyboardInput.sendCreation(input, anchor: anchor) { windows in
      editor = try readback(in: input.observation, activity: input.activity, deadline: input.deadline,
        windows: windows, original: original, priorRows: nil, check: input.check)
      return editor != nil
    }
    return (result, result == .completed ? editor : nil)
  }

  private static func readback(in observation: Observation, activity: Int, deadline: ContinuousClock.Instant,
    windows: DocumentWindows<AXUIElement>, original: OriginalEditor?, priorRows: DocumentRows?,
    check: @escaping () throws -> Void
  ) throws -> CreatedEditor? {
    let window = observation.window.window
    let app = AXUIElementCreateApplication(window.owner.pid)
    let until = min(deadline, observation.expires, ContinuousClock.now + .milliseconds(1200))
    let budget = AXReadBudget(deadline: until, check: check)
    repeat {
      try budget.spend(0)
      if let editor = try app.linkedElement(kAXFocusedUIElementAttribute, budget: budget) {
        let after = try DocumentWindows.read(window, budget: budget)
        let same = after.focused == window.ax
        let rows = same ? priorRows?.inserted(in: window) : nil
        if windows.confirms(after, insertedRow: rows != nil) {
          guard same || priorRows?.current(in: window) != false else { return nil }
          let target = same ? window : WindowRef(owner: window.owner, ax: after.focused)
          if let identity = try? WindowIdentity(target) {
            let created = CreatedEditor(window: identity, editor: editor, activity: activity,
              revision: observation.revision, original: original, windows: after, rows: rows)
            if created.current(activity, readback: budget) {
              try budget.spend(0)
              return created
            }
          }
        } else if after != windows {
          // Do not wait for an extra window or conflicting edit to disappear.
          return nil
        }
      }
      Thread.sleep(forTimeInterval: 0.04)
    } while .now < until
    return nil
  }
}

// Do not carry a copy of the draft into a later observation. The menu can
// move focus, so never follow the caret to check the original body.
fileprivate struct OriginalEditor {
  let control: Control
  let stamp: String

  init?(_ anchor: ElementState) throws {
    guard anchor.control.role == kAXTextAreaRole else { return nil }
    guard let value = anchor.value, anchor.text?.selection != nil else { throw Refusal.stale }
    control = Control(window: anchor.control.window, node: anchor.control.node, role: kAXTextAreaRole, depth: 0)
    stamp = sha(Data(value.utf8))
  }

  func preserved() -> Bool {
    let node = control.node
    guard control.window.owner.isCurrent, node.belongs(to: control.window.owner.pid),
      node.same(kAXWindowAttribute, control.window.ax),
      node.read(kAXRoleAttribute) as? String == control.role,
      (try? control.plainTextField(label: "")) == true, let actual = control.textAreaValue
    else { return false }
    return sha(Data(actual.utf8)) == stamp
  }
}

// Kept within one Desktop lease. Only the element reference reaches the Host.
struct CreatedEditor {
  let window: WindowIdentity
  let editor: AXUIElement
  let activity: Int
  let revision: [String: Int]
  let rows: DocumentRows?
  private let original: OriginalEditor?
  private let windows: DocumentWindows<AXUIElement>
  let expires = ContinuousClock.now + .seconds(60)

  fileprivate init(window: WindowIdentity, editor: AXUIElement, activity: Int, revision: [String: Int],
    original: OriginalEditor?, windows: DocumentWindows<AXUIElement>, rows: DocumentRows?) {
    self.window = window
    self.editor = editor
    self.activity = activity
    self.revision = revision
    self.rows = rows
    self.original = original
    self.windows = windows
  }

  static func unchanged(_ original: Int, current: Int, approvalClick: Bool) -> Bool {
    current >= original && current - original == (approvalClick ? 1 : 0)
  }

  func current(_ activity: Int, approvalClick: Bool = false, readback: AXReadBudget? = nil) -> Bool {
    let w = window.window
    let app = AXUIElementCreateApplication(w.owner.pid)
    var writable = DarwinBoolean(false)
    do {
      if let readback {
        // Only for effect observation. Subsequent publication and all writes
        // still require a newly listed, writable WindowIdentity.
        guard try w.validateTreeRoot(includeMenus: false, budget: readback).roots == [w.ax],
          window.attributesCurrent else { return false }
      } else {
        try window.check()
      }
      guard windows.focused == w.ax, !KeyboardPlan.sensitive(window.title),
        rows?.current(in: w) != false, original?.preserved() != false,
        try DocumentWindows.read(w, budget: readback ?? AXReadBudget()) == windows
      else { return false }
    } catch { return false }
    let control = Control(window: w, node: editor, role: kAXTextAreaRole, depth: 0)
    return .now < expires && w.owner.isCurrent
      && Self.unchanged(self.activity, current: activity, approvalClick: approvalClick)
      && app.same(kAXFocusedWindowAttribute, w.ax)
      && app.same(kAXFocusedUIElementAttribute, editor)
      && editor.belongs(to: w.owner.pid) && editor.same(kAXWindowAttribute, w.ax)
      && editor.read(kAXRoleAttribute) as? String == kAXTextAreaRole
      && (try? control.plainTextField(label: "")) == true
      && editor.enabled(for: kAXTextAreaRole)
      && control.textAreaValue == ""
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
