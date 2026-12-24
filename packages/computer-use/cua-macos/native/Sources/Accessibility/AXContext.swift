import AppKit

extension WindowRef {
  func focusPath(budget: AXReadBudget) throws -> [AXUIElement] {
    let app = AXUIElementCreateApplication(owner.pid)
    try budget.spend(4)
    guard app.same(kAXFocusedWindowAttribute, ax),
      var current = app.element(kAXFocusedUIElementAttribute)
    else { return [] }
    var reversed = [AXUIElement]()
    while !CFEqual(current, ax) {
      try budget.spend(5)
      guard reversed.count < 32, !reversed.contains(current),
        current.belongs(to: owner.pid), current.same(kAXWindowAttribute, ax),
        let parent = current.element(kAXParentAttribute)
      else { return [] }
      reversed.append(current)
      current = parent
    }
    return reversed.reversed()
  }
}

// Never traverse application children, other windows, recent files or menu
// commands. Only top-level menu headings are in the public read scope.
struct AXContext {
  let window: AXUIElement?
  let focus: AXUIElement?

  init(_ target: WindowRef, read: Bool = true) {
    guard read else {
      window = nil
      focus = nil
      return
    }
    let app = AXUIElementCreateApplication(target.owner.pid)
    window = app.element(kAXFocusedWindowAttribute)
    focus = app.element(kAXFocusedUIElementAttribute)
  }

  func check(_ target: WindowRef) throws {
    let current = AXContext(target)
    guard let window, let focus, current.window == window, current.focus == focus,
      window.belongs(to: target.owner.pid), focus.belongs(to: target.owner.pid)
    else { throw Refusal.stale }
  }

  func menu(_ target: WindowRef, room: Int, check: () throws -> Void) throws -> Object {
    let pid = target.owner.pid
    let app = AXUIElementCreateApplication(pid)
    guard window == target.ax, let bar = app.element(kAXMenuBarAttribute),
      bar.belongs(to: pid), bar.read(kAXRoleAttribute) as? String == kAXMenuBarRole,
      let items = try bar.checkedRead(kAXChildrenAttribute) as? [AXUIElement]
    else { throw Refusal.unavailable }
    var headings = [String]()
    for item in items.prefix(min(40, room)) {
      try check()
      guard item.belongs(to: pid), item.same(kAXParentAttribute, bar),
        item.read(kAXRoleAttribute) as? String == kAXMenuBarItemRole,
        let title = try item.checkedRead(kAXTitleAttribute) as? String,
        !PixelControl.sensitive(title)
      else { throw Refusal.unavailable }
      headings.append(short(title))
    }
    try self.check(target)
    return ["headings": headings, "truncated": items.count > headings.count]
  }
}

// A row can be recycled without changing its AX object. Bind the ordered
// parent chain as well as the receiver. Never search by label on mismatch.
struct AXPath: Equatable {
  let ancestors: [AXUIElement]
  let indices: [Int]

  init(_ control: Control) throws {
    var parents = [AXUIElement]()
    var positions = [Int]()
    var child = control.node
    for _ in 0..<control.depth {
      guard let parent = child.element(kAXParentAttribute),
        parent.belongs(to: control.window.owner.pid),
        parent == control.window.ax || parent.same(kAXWindowAttribute, control.window.ax),
        try parent.subrole() != kAXSecureTextFieldSubrole,
        let siblings = try parent.checkedRead(kAXChildrenAttribute) as? [AXUIElement],
        siblings.count <= 200, let index = siblings.firstIndex(of: child),
        index == siblings.lastIndex(of: child)
      else { throw Refusal.stale }
      parents.append(parent)
      positions.append(index)
      child = parent
    }
    guard child == control.window.ax else { throw Refusal.stale }
    ancestors = parents
    indices = positions
  }
}
