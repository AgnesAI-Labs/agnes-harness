import AppKit

extension WindowRef {
  func focusPath(depth: Int, budget: AXReadBudget) throws -> [AXUIElement] {
    let app = AXUIElementCreateApplication(owner.pid)
    let source = reader
    func element(_ node: AXUIElement, _ key: String) throws -> AXUIElement? {
      guard let raw = try source.read(node, key, budget: budget) as CFTypeRef?,
        CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
      return (raw as! AXUIElement)
    }
    do {
      guard try element(app, kAXFocusedWindowAttribute) == ax,
        var current = try element(app, kAXFocusedUIElementAttribute)
      else { return [] }
      var reversed = [AXUIElement]()
      var visited = Set<AXUIElement>()
      while current != ax {
        guard reversed.count < depth, visited.insert(current).inserted else { return [] }
        try source.checkOwner(current, budget: budget)
        guard try element(current, kAXWindowAttribute) == ax,
          let parent = try element(current, kAXParentAttribute) else { return [] }
        reversed.append(current)
        current = parent
      }
      return reversed.reversed()
    } catch is AXTreeReader<AXUIElement>.BranchFailure {
      return []
    }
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

  func check(_ target: WindowRef, receiver: AXUIElement? = nil) throws {
    guard let window, let focus,
      window.belongs(to: target.owner.pid), focus.belongs(to: target.owner.pid)
    else { throw Refusal.stale }
    let budget = AXReadBudget()
    let app = AXUIElementCreateApplication(target.owner.pid)
    func checkFocus() throws {
      guard target.owner.isCurrent,
        try app.linkedElement(kAXFocusedWindowAttribute, budget: budget) == window,
        try app.linkedElement(kAXFocusedUIElementAttribute, budget: budget) == focus
      else { throw Refusal.stale }
    }
    try checkFocus()
    try target.panelReceiver(budget).requireHost(
      target.binding, focusedWindow: window, target: receiver ?? target.ax, focus: focus)
    try checkFocus()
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

// Each complete, ordered child list belongs to one snapshot. A child holds
// only its offset and a link to the shared parent, never a copy of the chain.
struct AXPosition<Node: Hashable>: Equatable {
  final class Siblings {
    let parent: Node
    let role: String
    let path: AXPosition?
    let nodes: [Node]
    let root: Node
    let depth: Int

    init(parent: TreeIdentity<Node>, path: AXPosition?, nodes: [Node]) {
      self.parent = parent.node
      role = parent.role
      self.path = path
      self.nodes = nodes
      root = path?.siblings.root ?? parent.node
      depth = (path?.siblings.depth ?? 0) + 1
    }
  }

  let siblings: Siblings
  let index: Int

  func matches(_ node: Node, root: Node, depth: Int) -> Bool {
    siblings.root == root && siblings.depth == depth && siblings.nodes.indices.contains(index)
      && siblings.nodes[index] == node
  }

  // Tree comparisons need value equality across snapshots. Do not compare
  // entire sibling arrays for every row or query AX from Equatable.
  static func == (lhs: Self, rhs: Self) -> Bool {
    var a = lhs
    var b = rhs
    while true {
      guard a.index == b.index else { return false }
      if a.siblings === b.siblings { return true }
      guard a.siblings.parent == b.siblings.parent, a.siblings.role == b.siblings.role,
        a.siblings.depth == b.siblings.depth else { return false }
      guard let next = a.siblings.path, let other = b.siblings.path else {
        return a.siblings.path == nil && b.siblings.path == nil
      }
      a = next
      b = other
    }
  }
}

extension AXTreeReader {
  func checkedRole(_ node: Node, budget: AXReadBudget) throws -> String {
    try checkOwner(node, budget: budget)
    guard try node == root || read(node, kAXWindowAttribute, budget: budget) as? Node == root,
      let role = try read(node, kAXRoleAttribute, budget: budget) as? String, !role.isEmpty
    else { throw BranchFailure(.stale) }
    if let raw = try read(node, kAXSubroleAttribute, budget: budget) {
      guard let subrole = raw as? String, subrole != kAXSecureTextFieldSubrole
      else { throw BranchFailure(.stale) }
    }
    return role
  }

  // The parent itself may have been recycled while its descendants were read.
  func checkParent(_ parent: TreeIdentity<Node>, budget: AXReadBudget) throws {
    let node = parent.node
    guard try checkedRole(node, budget: budget) == parent.role else { throw BranchFailure(.stale) }
    if node != root {
      guard let expected = parent.parent,
        try read(node, kAXParentAttribute, budget: budget) as? Node == expected
      else { throw BranchFailure(.stale) }
    }
    if parent.role == kAXRowRole {
      let key = try read(node, kAXIdentifierAttribute, budget: budget) as? String
      guard let id = parent.rowID, !id.isEmpty, let key, key.utf8.elementsEqual(id)
      else { throw BranchFailure(.stale) }
    }
    if let selection = selectionAttribute(parent.role) {
      guard try read(node, selection, budget: budget) as? [Node] == parent.selection
      else { throw BranchFailure(.stale) }
    }
  }

  // Check every sibling, including later pages that could contain a second
  // occurrence. Replay in order to catch recycling without a count change.
  func verifiedSiblings(in parent: Node, budget: AXReadBudget, expectedCount: Int? = nil) throws -> [Node] {
    let siblings: [Node]
    if let size = try value(request(parent, budget: budget, { count(parent) })) {
      guard (1...AXTraversal.maxElements).contains(size), expectedCount == nil || expectedCount == size
      else { throw BranchFailure(.stale) }
      var first = [Node]()
      first.reserveCapacity(size)
      for start in stride(from: 0, to: size, by: 256) {
        let indices = start..<min(start + 256, size)
        let response = try request(parent, budget: budget) { range(parent, indices) }
        guard let page = try value(response), page.count == indices.count
        else { throw BranchFailure(.stale) }
        first.append(contentsOf: page)
      }
      for start in stride(from: 0, to: size, by: 256) {
        let indices = start..<min(start + 256, size)
        let response = try request(parent, budget: budget) { range(parent, indices) }
        guard let page = try value(response), first[indices].elementsEqual(page)
        else { throw BranchFailure(.stale) }
      }
      guard try value(request(parent, budget: budget, { count(parent) })) == size
      else { throw BranchFailure(.stale) }
      siblings = first
    } else {
      // Some providers expose AXChildren only as a single attribute.
      guard let first = try read(parent, kAXChildrenAttribute, budget: budget) as? [Node],
        first.count <= AXTraversal.maxElements, expectedCount == nil || expectedCount == first.count
      else { throw BranchFailure(.stale) }
      guard try read(parent, kAXChildrenAttribute, budget: budget) as? [Node] == first
      else { throw BranchFailure(.stale) }
      siblings = first
    }
    try budget.spend(0)
    return siblings
  }

  func verifiedPosition(of child: Node, in parent: Node, budget: AXReadBudget) throws -> Int {
    try verifiedPosition(of: child, in: parent, budget: budget, expected: nil)
  }

  private func verifiedPosition(
    of child: Node, in parent: Node, budget: AXReadBudget, expected: AXPosition<Node>?
  ) throws -> Int {
    let siblings: [Node]
    do {
      siblings = try verifiedSiblings(in: parent, budget: budget, expectedCount: expected?.siblings.nodes.count)
    } catch let failure as BranchFailure {
      throw failure.reason
    }
    guard let index = siblings.firstIndex(of: child), index == siblings.lastIndex(of: child)
    else { throw Refusal.stale }
    if let expected {
      guard index == expected.index, siblings == expected.siblings.nodes else { throw Refusal.stale }
    }
    return index
  }

  // A snapshot is a comparison baseline, never permission to dispatch.
  func revalidate(
    _ position: AXPosition<Node>, node: Node, role: String, depth: Int, budget: AXReadBudget
  ) throws {
    guard (1...AXTraversal.maxDepth).contains(depth),
      position.matches(node, root: root, depth: depth)
    else { throw Refusal.stale }
    func check(_ node: Node, role: String) throws {
      do {
        guard try checkedRole(node, budget: budget) == role else { throw Refusal.stale }
      } catch let failure as BranchFailure {
        throw failure.reason
      }
    }
    func checkParent(_ child: Node, _ parent: Node) throws {
      guard try axValue(request(child, budget: budget) { attribute(child, kAXParentAttribute) }) as? Node == parent
      else { throw Refusal.stale }
    }
    try check(node, role: role)
    var child = node
    var edge: AXPosition<Node>? = position
    while let current = edge {
      let group = current.siblings
      try checkParent(child, group.parent)
      try check(group.parent, role: group.role)
      _ = try verifiedPosition(of: child, in: group.parent, budget: budget, expected: current)
      try checkParent(child, group.parent)
      child = group.parent
      edge = group.path
    }
    guard child == root else { throw Refusal.stale }
    try budget.spend(0)
  }
}

// A row can be recycled without changing its AX object. Bind the ordered
// parent chain as well as the receiver. Never search by label on mismatch.
enum AXPath: Equatable {
  case snapshot(AXPosition<AXUIElement>)
  case direct([AXUIElement], [Int])

  var ancestors: [AXUIElement] {
    switch self {
    case .direct(let parents, _): return parents
    case .snapshot(let position):
      return sequence(first: position, next: { $0.siblings.path }).map { $0.siblings.parent }
    }
  }

  var indices: [Int] {
    switch self {
    case .direct(_, let positions): return positions
    case .snapshot(let position):
      return sequence(first: position, next: { $0.siblings.path }).map(\.index)
    }
  }

  private static func observed(_ control: Control) throws -> AXPosition<AXUIElement> {
    guard let identity = control.identity, let position = control.position, identity.node == control.node,
      identity.role == control.role, identity.parent == position.siblings.parent,
      position.matches(control.node, root: control.window.ax, depth: control.depth)
    else { throw Refusal.stale }
    return position
  }

  static func catalog(_ control: Control) throws -> Self {
    // Pixel inspection constructs standalone controls without a tree identity.
    if control.identity == nil { return try Self(control) }
    return .snapshot(try observed(control))
  }

  init(_ control: Control) throws {
    if control.identity != nil {
      let position = try Self.observed(control)
      try control.window.reader.revalidate(position, node: control.node, role: control.role,
        depth: control.depth, budget: AXReadBudget())
      self = .snapshot(position)
      return
    }
    var parents = [AXUIElement]()
    var positions = [Int]()
    var child = control.node
    let reader = control.window.reader
    let budget = AXReadBudget()
    var visited = Set<AXUIElement>()
    guard (0...AXTraversal.maxDepth).contains(control.depth) else { throw Refusal.stale }
    for _ in 0..<control.depth {
      guard visited.insert(child).inserted, child != control.window.ax,
        let parent = try child.checkedElement(kAXParentAttribute, budget: budget),
        parent.belongs(to: control.window.owner.pid),
        parent == control.window.ax || parent.same(kAXWindowAttribute, control.window.ax),
        try parent.subrole() != kAXSecureTextFieldSubrole
      else { throw Refusal.stale }
      let index = try reader.verifiedPosition(of: child, in: parent, budget: budget)
      guard try child.checkedElement(kAXParentAttribute, budget: budget) == parent
      else { throw Refusal.stale }
      parents.append(parent)
      positions.append(index)
      child = parent
    }
    guard child == control.window.ax else { throw Refusal.stale }
    self = .direct(parents, positions)
  }
}
