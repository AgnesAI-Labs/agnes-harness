import AppKit

// A repeated object is ambiguous even when one occurrence happens to have
// the expected parent. Keep other branches available for partial comparisons.
struct TreePositions<Key: Hashable> {
  private var positions = [Key: Int]()
  private var repeated = Set<Key>()
  var ambiguous: Bool { !repeated.isEmpty }

  init(_ keys: [Key]) {
    for (index, key) in keys.enumerated() {
      if positions.updateValue(index, forKey: key) != nil { repeated.insert(key) }
    }
  }

  subscript(key: Key) -> Int? {
    repeated.contains(key) ? nil : positions[key]
  }
}

// Private comparison evidence only. Do not serialize parent handles, selection
// handles or provider identifiers. Never resolve a target by title or index.
struct TreeIdentity<Node: Hashable>: Equatable {
  let node: Node
  let role: String
  let parent: Node?
  var rowID: Data?
  var selection: [Node]?
  // Sparse observations retain the original AX offsets for relocation only.
  // Complete paths already carry their verified index in AXPosition.
  var originalIndex: Int?
  var unreadableChildRanges = [Range<Int>]()
  var childCountUnknown = false

  func sameObject(as other: Self) -> Bool {
    node == other.node && role == other.role && rowID == other.rowID
  }

  // A cutoff below a different branch says nothing about this receiver.
  // Only complete, ordered sibling groups have positions. A recycled row,
  // selection container or sheet still needs its own wider proof.
  func independentTarget(_ position: AXPosition<Node>?, root: Node, depth: Int) -> Bool {
    guard let position, position.matches(node, root: root, depth: depth),
      parent == position.siblings.parent, role != kAXRowRole, role != kAXSheetRole,
      selectionAttribute(role) == nil else { return false }
    var edge: AXPosition<Node>? = position
    var child = node
    while let current = edge {
      let group = current.siblings
      guard group.nodes.indices.contains(current.index), group.nodes[current.index] == child,
        group.role != kAXRowRole, group.role != kAXSheetRole, selectionAttribute(group.role) == nil
      else { return false }
      if group.path == nil { return group.parent == root && group.role == kAXWindowRole }
      child = group.parent
      edge = group.path
    }
    return false
  }

  static func compatible(_ before: [Self], _ after: [Self]) -> Bool {
    guard reliable(before), reliable(after), before.first?.node == after.first?.node else {
      return false
    }
    let current = Dictionary(uniqueKeysWithValues: after.map { ($0.node, $0) })
    let keys = Set(after.compactMap(\.rowID))
    return before.allSatisfy { old in
      if let new = current[old.node] { return old.sameObject(as: new) }
      // A stable key reappearing on another handle is ambiguous too.
      return old.rowID.map { !keys.contains($0) } ?? true
    }
  }

  static func reliable(_ rows: [Self]) -> Bool {
    guard let root = rows.first, root.parent == nil, root.role == kAXWindowRole else {
      return false
    }
    var keys = Set<Data>()
    var indices = [Node: Int]()
    for (index, row) in rows.enumerated() {
      if index > 0 {
        guard let parent = row.parent, indices[parent] != nil else { return false }
      }
      guard indices.updateValue(index, forKey: row.node) == nil else { return false }
      if row.role == kAXRowRole {
        guard let key = row.rowID, !key.isEmpty, keys.insert(key).inserted else { return false }
      }
    }
    for row in rows {
      if let selection = row.selection {
        guard selection.count <= 1,
          selection.allSatisfy({ selected in
            guard let index = indices[selected] else { return false }
            return rows[index].parent == row.node
          })
        else { return false }
      }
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
    let oldNodes = before.map(\.node)
    let newNodes = after.map(\.node)
    let oldPositions = TreePositions(full ? [] : oldNodes)
    let newPositions = TreePositions(full ? [] : newNodes)
    let oldKeys = TreePositions(full ? [] : before.compactMap(\.rowID))
    let newKeys = TreePositions(full ? [] : after.compactMap(\.rowID))
    return try TreeDelta.compare(
      oldNodes, newNodes,
      completeBefore: full, completeAfter: full
    ) { i, j in
      if !full {
        var a = before[i]
        var b = after[j]
        for depth in 0...AXTraversal.maxDepth {
          guard a.sameObject(as: b), a.parent == b.parent else { return nil }
          if a.role == kAXRowRole {
            guard let id = a.rowID, !id.isEmpty, oldKeys[id] != nil, newKeys[id] != nil
            else { return nil }
          }
          guard let parent = a.parent else {
            guard a.role == kAXWindowRole else { return nil }
            break
          }
          guard depth < AXTraversal.maxDepth, let old = oldPositions[parent],
            let new = newPositions[parent]
          else { return nil }
          a = before[old]
          b = after[new]
        }
      }
      let changed = try update(i, j)
      return before[i] != after[j] ? reference(i) : changed
    }
  }

  // Also recheck ancestors: a recycled table row can retain its editor object.
  static func checkPath(_ leaf: Node, in rows: [Self], current: (Self) throws -> Self) throws {
    let indices = TreePositions(rows.map(\.node))
    var next = leaf
    var visited = Set<Node>()
    for _ in 0...AXTraversal.maxDepth {
      guard let index = indices[next], visited.insert(next).inserted
      else { throw Refusal.stale }
      let row = rows[index]
      guard try current(row) == row else { throw Refusal.stale }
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
    let control = element.control
    guard let identity = control.identity, identity.node == control.node, identity.role == control.role,
      control.window.binding == window.window.binding
    else { throw Refusal.stale }
    try TreeIdentity.checkPath(
      control.node, in: elements.compactMap { $0.control.identity }
    ) { old in
      guard old.node.read(kAXRoleAttribute) as? String == old.role else { throw Refusal.stale }
      return try .read(old.node, role: old.role, window: window.window)
    }
    // ElementState.validate rebuilds a catalog from the same Control. Equality
    // there cannot detect a live reorder or a newly secure ancestor.
    if control.node == window.window.ax {
      guard control.depth == 0, identity.parent == nil, control.role == kAXWindowRole
      else { throw Refusal.stale }
    } else {
      _ = try AXPath(control)
    }
  }
}
