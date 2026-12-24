import ApplicationServices
import CUADomain

enum AXRootDiscovery {
  // Keep read scope separate from AXWindows membership for operations.
  static func scoped<Node: Hashable>(
    to target: Node, application: Node, appChildren: [Node], windows: [Node], focused: Node?,
    ownedRole: (Node) throws -> String?,
    links: (Node) throws -> (parent: Node?, window: Node?),
    children: (Node) throws -> [Node]
  ) throws -> [Node] {
    var sources = Set(appChildren)
    sources.formUnion(windows)
    if let focused { sources.insert(focused) }
    guard sources.contains(target), try ownedRole(target) == kAXWindowRole else {
      throw Refusal.stale
    }
    let document = try links(target)
    guard document.window == nil || document.window == target,
      document.parent == nil || document.parent == application
    else { throw Refusal.stale }

    var roots = [target]
    var parents = [Node: Node]()
    var cursor = 0
    while cursor < roots.count {
      let parent = roots[cursor]
      cursor += 1
      for child in try children(parent) {
        guard child != target else { throw Refusal.stale }
        if let prior = parents[child] {
          guard prior == parent else { throw Refusal.stale }
          continue
        }
        parents[child] = parent
        guard let role = try ownedRole(child), role != kAXWindowRole else { throw Refusal.stale }
        guard role == kAXSheetRole else { continue }
        let link = try links(child)
        guard link.parent == parent, link.window == target else { throw Refusal.stale }
        roots.append(child)
      }
    }
    // An app-level panel can be unrelated. A link into this document without
    // the reverse child edge means the two reads disagree about its scope.
    let scope = Set(roots)
    for node in sources where node != target && parents[node] == nil {
      let role = try ownedRole(node)
      guard role == kAXSheetRole || role == kAXWindowRole else { continue }
      let link = try links(node)
      if link.parent.map(scope.contains) == true || link.window.map(scope.contains) == true {
        throw Refusal.stale
      }
    }
    return roots
  }
}

extension WindowRef {
  func treeRoots(budget: AXReadBudget) throws -> [AXUIElement] {
    let app = AXUIElementCreateApplication(owner.pid)
    func list(_ name: String) throws -> [AXUIElement] {
      guard let raw = try app.checkedRead(name, budget: budget) else { return [] }
      guard let items = raw as? [AXUIElement] else { throw Refusal.unavailable }
      return items
    }
    func element(_ node: AXUIElement, _ name: String) throws -> AXUIElement? {
      guard let raw = try node.checkedRead(name, budget: budget) else { return nil }
      guard CFGetTypeID(raw) == AXUIElementGetTypeID() else { throw Refusal.unavailable }
      return (raw as! AXUIElement)
    }
    return try AXRootDiscovery.scoped(
      to: ax, application: app, appChildren: list(kAXChildrenAttribute), windows: list(kAXWindowsAttribute),
      focused: element(app, kAXFocusedWindowAttribute),
      ownedRole: { node in
        try budget.spend()
        var pid: pid_t = 0
        try requireAXSuccess(AXUIElementGetPid(node, &pid))
        guard pid == owner.pid else { return nil }
        guard let role = try node.checkedRead(kAXRoleAttribute, budget: budget) as? String,
          !role.isEmpty else { throw Refusal.unavailable }
        return role
      },
      links: { node in
        try (element(node, kAXParentAttribute), element(node, kAXWindowAttribute))
      },
      children: { node in
        try WindowRef(owner: owner, ax: node).reader.windowChildren(budget: budget)
      })
  }
}
