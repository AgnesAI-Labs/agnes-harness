import AppKit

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
    guard selected.count == 1, let row = selected.first, !before.contains(row),
      let index = after.firstIndex(of: row), Set(after).count == after.count
    else { return false }
    let old = Set(before)
    guard old.count == before.count, old.isSubset(of: Set(after)) else { return false }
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
      table.read(kAXRowsAttribute) as? [AXUIElement] == rows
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
      (try? editor.validate()) != nil, (try? table.validate()) != nil
    else { return nil }
    return DocumentRows(table.control.node, observation.window.window)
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
