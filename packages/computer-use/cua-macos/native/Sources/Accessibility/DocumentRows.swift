import AppKit

// Compare AX objects, never titles or geometry. A focused object can
// corroborate a window, but cannot prove that it appeared just now.
struct DocumentWindows<Node: Hashable>: Equatable {
  let focused: Node
  private let members: Set<Node>
  // Match the byte identity used by WindowIdentity.documentStamp().
  private let documents: [Node: Data]

  init(_ sources: AXRootSources<Node>, ownedRole: (Node) throws -> String?,
    document: (Node) throws -> String?
  ) throws {
    guard let focus = sources.focused,
      sources.windows.contains(focus) || sources.appChildren.contains(focus)
    else { throw Refusal.stale }
    func role(_ node: Node) throws -> String {
      guard let role = try ownedRole(node), !role.isEmpty, role != kAXSheetRole
      else { throw Refusal.stale }
      return role
    }
    // documents() deliberately preserves AXWindows, including duplicate
    // or unverified entries. Validate those too before using the union.
    let all = try sources.documents(ownedRole: role)
    _ = try WindowSnapshot.membership(all)
    var stamps = [Node: Data]()
    for node in all {
      guard try role(node) == kAXWindowRole else { throw Refusal.stale }
      if let name = try document(node) {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw Refusal.stale }
        stamps[node] = Data(name.utf8)
      }
    }
    guard all.contains(focus) else { throw Refusal.stale }
    focused = focus
    members = Set(all)
    documents = stamps
  }

  var document: String? { documents[focused].map { String(decoding: $0, as: UTF8.self) } }

  func confirms(_ next: Self, insertedRow: Bool) -> Bool {
    let newWindow = next.focused != focused
    guard members.isSubset(of: next.members), !newWindow || !members.contains(next.focused),
      NewDocument.unambiguous(newWindow: newWindow, additions: next.members.count - members.count)
    else { return false }
    for node in members where node != next.focused {
      guard documents[node] == next.documents[node] else { return false }
    }
    if let name = next.document,
      documents.values.contains(where: { String(decoding: $0, as: UTF8.self) == name }) { return false }
    if insertedRow { return !newWindow && document == nil && next.document == nil }
    return NewDocument.changed(newWindow: newWindow, before: document, after: next.document)
  }
}

extension DocumentWindows where Node == AXUIElement {
  private static func checkDocument(_ node: AXUIElement, budget: AXReadBudget) throws -> String? {
    guard try node.checkedRead(kAXSubroleAttribute, budget: budget) as? String == kAXStandardWindowSubrole,
      let modal = try node.checkedRead(kAXModalAttribute, budget: budget),
      CFGetTypeID(modal) == CFBooleanGetTypeID(), modal as? Bool == false
    else { throw Refusal.stale }
    if let raw = try node.checkedRead(kAXIdentifierAttribute, budget: budget) {
      guard let id = raw as? String, !["open-panel", "save-panel"].contains(id)
      else { throw Refusal.stale }
    }
    guard let value = try node.checkedRead(kAXDocumentAttribute, budget: budget) else { return nil }
    guard let name = value as? String else { throw Refusal.stale }
    return name
  }

  static func read(_ window: WindowRef, budget: AXReadBudget) throws -> Self {
    let owner = window.owner
    _ = try owner.validate()
    let app = AXUIElementCreateApplication(owner.pid)
    let sources = try app.rootSources(budget: budget)
    let result = try Self(sources, ownedRole: { try $0.ownedRole(pid: owner.pid, budget: budget) },
      document: { try checkDocument($0, budget: budget) })
    guard owner.isCurrent, window.numberIsCurrent,
      try app.linkedElement(kAXFocusedWindowAttribute, budget: budget) == result.focused
    else { throw Refusal.stale }
    return result
  }
}

// For editors without AXDocument, require a unique, stable list and exactly
// one newly selected row. Never use a title, row index or the visible page.
struct DocumentRows {
  private let table: AXUIElement
  private let rows: [AXUIElement]
  private let selection: [AXUIElement]

  static func provesInsertion<T: Hashable>(
    _ before: [T], _ after: [T], selected: [T],
    grouped: (T, T) -> Bool = { _, _ in false }
  ) -> Bool {
    guard !before.isEmpty, selected.count == 1, let row = selected.first, !before.contains(row),
      let index = after.firstIndex(of: row), Set(after).count == after.count
    else { return false }
    let old = Set(before)
    guard old.count == before.count, after.filter(old.contains) == before else { return false }
    if after.count == before.count + 1 { return true }
    // Some tables insert a static section heading immediately before the
    // first document of a new group. Two ordinary rows remain ambiguous.
    guard after.count == before.count + 2, index > 0, !old.contains(after[index - 1])
    else { return false }
    return grouped(after[index - 1], row)
  }

  private static func grouped(
    _ header: AXUIElement, _ document: AXUIElement, in window: WindowRef
  ) -> Bool {
    func shape(_ row: AXUIElement, childRole: String, actionable: Bool) -> Bool {
      guard row.read(kAXRoleAttribute) as? String == kAXRowRole,
        let cells = row.read(kAXChildrenAttribute) as? [AXUIElement],
        cells.count == 1, let cell = cells.first,
        cell.read(kAXRoleAttribute) as? String == kAXCellRole,
        let children = cell.read(kAXChildrenAttribute) as? [AXUIElement],
        children.count == 1, let child = children.first,
        child.read(kAXRoleAttribute) as? String == childRole
      else { return false }
      for node in [row, cell, child] {
        guard node.belongs(to: window.owner.pid), node.same(kAXWindowAttribute, window.ax)
        else { return false }
        var names: CFArray?
        guard AXUIElementCopyActionNames(node, &names) == .success, let names,
          (CFArrayGetCount(names) > 0) == actionable
        else { return false }
      }
      return true
    }
    return shape(header, childRole: kAXStaticTextRole, actionable: false)
      && shape(document, childRole: kAXRowRole, actionable: true)
  }

  private init?(_ table: AXUIElement, _ window: WindowRef) {
    guard table.belongs(to: window.owner.pid), table.same(kAXWindowAttribute, window.ax),
      table.read(kAXRoleAttribute) as? String == kAXTableRole,
      let rows = table.read(kAXRowsAttribute) as? [AXUIElement],
      !rows.isEmpty, rows.count <= 2048, Set(rows).count == rows.count,
      let selection = table.read(kAXSelectedRowsAttribute) as? [AXUIElement],
      selection.count == 1, let row = selection.first, rows.contains(row),
      row.belongs(to: window.owner.pid), row.same(kAXWindowAttribute, window.ax),
      row.read(kAXRoleAttribute) as? String == kAXRowRole,
      table.read(kAXRowsAttribute) as? [AXUIElement] == rows,
      table.read(kAXSelectedRowsAttribute) as? [AXUIElement] == selection
    else { return nil }
    self.table = table
    self.rows = rows
    self.selection = selection
  }

  static func before(_ observation: Observation) -> DocumentRows? {
    let tables = observation.elements.filter { $0.control.role == kAXTableRole }
    let editors = observation.elements.filter { $0.control.role == kAXTextAreaRole }
    guard tables.count == 1, let table = tables.first,
      editors.count == 1, let editor = editors.first, editor.value?.isEmpty == false,
      (try? observation.checkTreePath(editor)) != nil, (try? observation.checkTreePath(table)) != nil,
      (try? editor.validate()) != nil, (try? table.validate()) != nil,
      let evidence = DocumentRows(table.control.node, observation.window.window),
      table.control.identity?.selection == evidence.selection
    else { return nil }
    return evidence
  }

  func inserted(in window: WindowRef) -> DocumentRows? {
    guard let next = DocumentRows(table, window),
      Self.provesInsertion(rows, next.rows, selected: next.selection, grouped: {
        Self.grouped($0, $1, in: window)
      })
    else { return nil }
    return next
  }

  func current(in window: WindowRef) -> Bool {
    guard let now = DocumentRows(table, window) else { return false }
    return now.rows == rows && now.selection == selection
  }
}
