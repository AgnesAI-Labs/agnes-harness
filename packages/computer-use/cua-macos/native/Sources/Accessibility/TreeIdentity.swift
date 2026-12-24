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

  // Sparse offsets are relocation hints. A write needs a verified edge
  // and no unreadable children on the receiver or its ancestor chain.
  var hasPathEvidence: Bool {
    originalIndex == nil && !childCountUnknown && unreadableChildRanges.isEmpty
      && role != kAXSheetRole && (role == kAXWindowRole) == (parent == nil)
  }

  // A cutoff below a different branch says nothing about this receiver.
  // Only complete, ordered sibling groups have positions. A recycled row,
  // selection container or sheet still needs its own wider proof.
  func independentTarget(_ position: AXPosition<Node>?, root: Node, depth: Int) -> Bool {
    guard hasPathEvidence, (1...AXTraversal.maxDepth).contains(depth),
      let position, position.matches(node, root: root, depth: depth),
      parent == position.siblings.parent, role != kAXRowRole,
      selectionAttribute(role) == nil else { return false }
    var edge: AXPosition<Node>? = position
    var child = node
    while let current = edge {
      let group = current.siblings
      guard group.nodes.indices.contains(current.index), group.nodes[current.index] == child,
        group.role != kAXRowRole, group.role != kAXSheetRole, selectionAttribute(group.role) == nil
      else { return false }
      if group.path == nil { return group.parent == root && group.role == kAXWindowRole }
      guard group.parent != root, group.role != kAXWindowRole else { return false }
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
    try verifyPath(leaf, in: rows) { row in
      guard try current(row) == row else { throw Refusal.stale }
    }
  }

  fileprivate static func verifyPath(_ leaf: Node, in rows: [Self], verify: (Self) throws -> Void) throws {
    let indices = TreePositions(rows.map(\.node))
    var next = leaf
    var visited = Set<Node>()
    for _ in 0...AXTraversal.maxDepth {
      guard let index = indices[next], visited.insert(next).inserted
      else { throw Refusal.stale }
      let row = rows[index]
      guard row.hasPathEvidence else { throw Refusal.stale }
      try verify(row)
      guard let parent = row.parent else {
        guard row.node == rows.first?.node else { throw Refusal.stale }
        return
      }
      next = parent
    }
    throw Refusal.stale
  }
}

extension AXTreeReader {
  // Keep the original count, both ordered reads, and every ownership and
  // parent check in revalidate. A provider may reject the same whole range
  // that discovery could only establish by splitting AXChildren.
  func revalidateTarget(
    _ position: AXPosition<Node>, node: Node, role: String, depth: Int, budget: AXReadBudget
  ) throws {
    var replay = self
    var recoveryError: Error?
    // Remember how to split, never what was read. verifiedSiblings will
    // request the same pages twice and must observe a reorder on replay.
    var failed = [Node: Set<Range<Int>>]()
    func split(_ parent: Node, _ indices: Range<Int>) throws -> [Node] {
      let middle = indices.lowerBound + indices.count / 2
      let slices = indices.count <= 5
        ? indices.map { $0..<($0 + 1) }
        : [indices.lowerBound..<middle, middle..<indices.upperBound]
      var children = [Node]()
      for slice in slices {
        if failed[parent]?.contains(slice) != true {
          let reply = try request(parent, budget: budget) { range(parent, slice) }
          if reply.0 != .failure && reply.0 != .cannotComplete {
            guard let page = try axValue(reply), page.count == slice.count else { throw Refusal.stale }
            children += page
            continue
          }
          guard slice.count > 1 else { throw Refusal.unavailable }
          failed[parent, default: []].insert(slice)
        }
        children += try split(parent, slice)
      }
      return children
    }
    replay.range = { parent, indices in
      if failed[parent]?.contains(indices) != true {
        let response = range(parent, indices)
        guard response.0 == .failure || response.0 == .cannotComplete, indices.count > 1
        else { return response }
        failed[parent, default: []].insert(indices)
      }
      do {
        return (.success, try budget.recovering { try split(parent, indices) })
      } catch {
        // The AX callback cannot throw. Restore the original error below.
        recoveryError = error
        return (.failure, nil)
      }
    }
    do {
      try replay.revalidate(position, node: node, role: role, depth: depth, budget: budget)
    } catch { throw recoveryError ?? error }
  }

  func checkModalScope(_ scope: AXReadScope<Node>, budget: AXReadBudget) throws {
    guard !scope.readOnly, scope.roots == [root],
      let modal = try axValue(request(root, budget: budget) { attribute(root, kAXModalAttribute) }) as? NSNumber,
      CFGetTypeID(modal) == CFBooleanGetTypeID(), !modal.boolValue
    else { throw Refusal.stale }
  }

  // Keep only the path when scanning a large snapshot. Retain duplicate
  // occurrences so verifyPath still rejects an ambiguous receiver.
  func checkTarget<NodeRows: Sequence>(
    _ target: TreeIdentity<Node>, position: AXPosition<Node>?, depth: Int,
    in rows: NodeRows, budget: AXReadBudget
  ) throws where NodeRows.Element == TreeIdentity<Node>? {
    var path: Set<Node> = [target.node]
    if let position {
      guard position.matches(target.node, root: root, depth: depth),
        target.parent == position.siblings.parent, depth <= AXTraversal.maxDepth
      else { throw Refusal.stale }
      for edge in sequence(first: position, next: { $0.siblings.path }) {
        guard path.insert(edge.siblings.parent).inserted else { throw Refusal.stale }
      }
    } else {
      guard target.node == root, depth == 0, target.parent == nil, target.role == kAXWindowRole
      else { throw Refusal.stale }
    }
    var chain = [TreeIdentity<Node>]()
    for (index, row) in rows.enumerated() {
      if index.isMultiple(of: 256) { try budget.spend(0) }
      if let row, path.contains(row.node) { chain.append(row) }
    }
    guard chain.first?.node == root, chain.count == path.count, chain.contains(target)
    else { throw Refusal.stale }
    do {
      try TreeIdentity.verifyPath(target.node, in: chain) { row in
        try checkParent(row, budget: budget)
      }
    } catch let failure as BranchFailure { throw failure.reason }
    if let position {
      try revalidateTarget(position, node: target.node, role: target.role, depth: depth, budget: budget)
    }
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
  func checkTreePath(_ element: ElementState, budget: AXReadBudget? = nil) throws {
    let control = element.control
    let budget = budget ?? AXReadBudget(recoveryCalls: limit, deadline: min(expires, .now + .seconds(2)))
    try budget.spend(0)
    guard let identity = control.identity, identity.node == control.node, identity.role == control.role,
      control.window.binding == window.window.binding
    else { throw Refusal.stale }
    let reader = window.window.reader
    try reader.checkTarget(identity, position: control.position, depth: control.depth,
      in: elements.lazy.map { $0.control.identity }, budget: budget)
    if visual == nil {
      guard let scope = window.window.readScope else { throw Refusal.stale }
      // Rediscover the document and its linked sheets, including app-level
      // peers missing from the window's own AXChildren.
      try window.checkTree(budget: budget)
      try reader.checkModalScope(scope, budget: budget)
    }
  }
}
