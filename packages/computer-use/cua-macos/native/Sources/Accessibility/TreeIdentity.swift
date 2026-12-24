import AppKit

// Private comparison evidence only. Do not serialize parent handles, selection
// handles or provider identifiers. Never resolve a target by title or index.
struct TreeIdentity<Node: Equatable>: Equatable {
  let node: Node
  let role: String
  let parent: Node?
  var rowID: Data?
  var selection: [Node]?

  func sameObject(as other: Self) -> Bool {
    node == other.node && role == other.role && rowID == other.rowID
  }

  static func compatible(_ before: [Self], _ after: [Self]) -> Bool {
    guard reliable(before), reliable(after), before.first?.node == after.first?.node else {
      return false
    }
    return before.allSatisfy { old in
      if let new = after.first(where: { $0.node == old.node }) { return old.sameObject(as: new) }
      // A stable key reappearing on another handle is ambiguous too.
      return old.rowID == nil || !after.contains { $0.rowID == old.rowID }
    }
  }

  static func reliable(_ rows: [Self]) -> Bool {
    guard let root = rows.first, root.parent == nil, root.role == kAXWindowRole else {
      return false
    }
    var keys = Set<Data>()
    for (index, row) in rows.enumerated() {
      guard !rows[..<index].contains(where: { $0.node == row.node }) else { return false }
      if row.role == kAXRowRole {
        guard let key = row.rowID, !key.isEmpty, keys.insert(key).inserted else { return false }
      }
      if let selection = row.selection {
        guard selection.count <= 1,
          selection.allSatisfy({ selected in
            rows.contains { $0.node == selected && $0.parent == row.node }
          })
        else { return false }
      }
      if index > 0 && !rows[..<index].contains(where: { $0.node == row.parent }) { return false }
    }
    return true
  }

  // Complete snapshots can establish movement. With partial coverage only
  // compare states on the same unambiguous branch, never recycled descendants.
  static func delta(
    _ before: [Self], _ after: [Self], complete: Bool, reference: (Int) -> String,
    update: (Int, Int) throws -> String?
  ) rethrows -> TreeDelta {
    let full = complete && compatible(before, after)
    return try TreeDelta.compare(
      before.map(\.node), after.map(\.node),
      completeBefore: full, completeAfter: full
    ) { i, j in
      if !full {
        var a = before[i]
        var b = after[j]
        for depth in 0...12 {
          guard a.sameObject(as: b), a.parent == b.parent,
            a.role != kAXRowRole
              || (a.rowID?.isEmpty == false
                && before.filter({ $0.rowID == a.rowID }).count == 1
                && after.filter({ $0.rowID == b.rowID }).count == 1)
          else { return nil }
          guard let parent = a.parent else {
            guard a.role == kAXWindowRole else { return nil }
            break
          }
          guard depth < 12, let old = before.first(where: { $0.node == parent }),
            let new = after.first(where: { $0.node == parent })
          else { return nil }
          a = old
          b = new
        }
      }
      let changed = try update(i, j)
      return before[i] != after[j] ? reference(i) : changed
    }
  }

  // Also recheck ancestors: a recycled table row can retain its editor object.
  static func checkPath(_ leaf: Node, in rows: [Self], current: (Self) throws -> Self) throws {
    var next: Node? = leaf
    for _ in 0...12 {
      guard let row = rows.first(where: { $0.node == next }),
        try current(row) == row
      else { throw Refusal.stale }
      guard let parent = row.parent else {
        guard row.node == rows.first?.node else { throw Refusal.stale }
        return
      }
      next = parent
    }
    throw Refusal.stale
  }
}

extension TreeIdentity where Node == AXUIElement {
  static func read(_ node: AXUIElement, role: String, window: WindowRef) throws -> Self {
    let root = node == window.ax
    if !root {
      guard node.belongs(to: window.owner.pid), node.same(kAXWindowAttribute, window.ax) else {
        throw Refusal.stale
      }
    }
    let parent = root ? nil : try node.checkedRead(kAXParentAttribute)
    guard root || parent.map({ CFGetTypeID($0) == AXUIElementGetTypeID() }) == true else {
      throw Refusal.stale
    }
    var record = Self(node: node, role: role, parent: parent.map { $0 as! AXUIElement })
    if role == kAXRowRole {
      if let id = try node.checkedRead(kAXIdentifierAttribute) as? String, id.utf8.count <= 512 {
        record.rowID = Data(id.utf8)
      }
    }
    if let name = selectionAttribute(role) {
      record.selection = try axValue(node.selectionSample(name))
    }
    return record
  }
}

extension Observation {
  func checkTreePath(_ element: ElementState) throws {
    guard element.control.identity != nil else { throw Refusal.stale }
    try TreeIdentity.checkPath(
      element.control.node, in: elements.compactMap { $0.control.identity }
    ) { old in
      guard old.node.read(kAXRoleAttribute) as? String == old.role else { throw Refusal.stale }
      return try .read(old.node, role: old.role, window: window.window)
    }
  }
}
