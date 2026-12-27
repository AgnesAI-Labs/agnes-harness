import ApplicationServices
import CUADomain

struct AXRootSources<Node: Hashable> {
  let appChildren: [Node]
  let windows: [Node]
  let focused: Node?

  // Preserve the raw AXWindows inventory for ambiguity and write checks.
  // Only verified document objects may supplement it for observation.
  func documents(ownedRole: (Node) throws -> String?) throws -> [Node] {
    var result = windows
    var seen = Set(windows)
    for node in appChildren + (focused.map { [$0] } ?? []) where seen.insert(node).inserted {
      if try ownedRole(node) == kAXWindowRole { result.append(node) }
    }
    return result
  }

  func scope(
    to target: Node, application: Node, menu: Node?,
    ownedRole: (Node) throws -> String?,
    links: (Node) throws -> (parent: Node?, window: Node?),
    children: (Node) throws -> [Node]
  ) throws -> AXReadScope<Node> {
    let roots = try AXRootDiscovery.scoped(to: target, application: application,
      appChildren: appChildren, windows: windows, focused: focused,
      ownedRole: ownedRole, links: links, children: children)
    if let menu {
      guard let focused, roots.contains(focused), try ownedRole(menu) == kAXMenuBarRole,
        !windows.contains(menu) else { throw Refusal.stale }
      let link = try links(menu)
      guard link.parent == application, link.window == nil else { throw Refusal.stale }
      for other in appChildren where other != menu {
        if try ownedRole(other) == kAXMenuBarRole { throw Refusal.stale }
      }
    }
    return AXReadScope(roots: roots, listed: windows.contains(target), menu: menu,
      receiver: menu == nil ? nil : focused)
  }
}

extension AXReadScope where Node == AXUIElement {
  func pressableCommand(_ key: String, in window: WindowRef, budget: AXReadBudget) throws -> AXUIElement {
    let options = try StateOptions([:])
    let reader = window.reader
    return try commandItem(key, in: reader, depth: options.depth, limit: options.limit,
      budget: budget) { candidate in
        let result = try reader.request(candidate, budget: budget) { () -> (AXError, CFArray?) in
          var names: CFArray?
          let status = AXUIElementCopyActionNames(candidate, &names)
          return (status, names)
        }
        return try AXActionCatalog.strings(result.0, result.1).contains(kAXPressAction)
      }
  }
}

// Pin read evidence to the observation, including subsequent cursor reads.
// No menu or sheet is a second writable window.
struct AXReadScope<Node: Hashable>: Equatable {
  let roots: [Node]
  let listed: Bool
  let menu: Node?
  let receiver: Node?
  var readOnly: Bool { !listed || roots.count != 1 || menu != nil }

  func project<Element>(
    _ reader: AXTreeReader<Node>, depth: Int, limit: Int, budget: AXReadBudget, focusPath: [Node],
    make: (TreeIdentity<Node>, Int, AXPosition<Node>?, Bool) -> Element
  ) throws -> AXSnapshot<Element> {
    try AXTraversal.validate(depth: depth, limit: limit)
    guard roots.first == reader.root else { throw Refusal.stale }
    let room = max(0, limit - 1 - min(depth, focusPath.count))
    let menus = try menuRows(reader, depth: depth, room: room, budget: budget)
    let sheets = Set(roots.dropFirst())
    let menuNodes = Set(menus.controls.map { $0.0.node })
    var conflict = false
    // Sheets already have a verified edge from the document. Follow that
    // edge once, retaining real parent, depth, focus priority and AX offsets.
    var result = try reader.project(depth: depth, limit: limit - menus.controls.count,
      budget: budget, focusPath: focusPath) { row, level, position in
        if (row.role == kAXWindowRole) != (row.node == reader.root)
          || (row.role == kAXSheetRole) != sheets.contains(row.node)
          || menuNodes.contains(row.node) || row.role == kAXMenuBarRole {
          conflict = true
        }
        return make(row, level, position, false)
      }
    guard !conflict else { throw Refusal.stale }
    result.controls += menus.controls.map { make($0.0, $0.1, nil, true) }
    result.limits = Set(result.limits + menus.limits).sorted()
    return result
  }

  // Resolve the chord, not its business effect. A disabled or ambiguous
  // command must never fall through to an unrelated item with a similar title.
  func commandItem(_ key: String, in reader: AXTreeReader<Node>, depth: Int, limit: Int,
    budget: AXReadBudget, pressable: (Node) throws -> Bool
  ) throws -> Node {
    guard listed, roots == [reader.root], receiver == reader.root, menu != nil else { throw Refusal.stale }
    try AXTraversal.validate(depth: depth, limit: limit)
    let tree = try menuRows(reader, depth: depth, room: limit, budget: budget)
    guard tree.complete else { throw Refusal.unavailable }
    var target: Node?
    do {
      for (row, _) in tree.controls where row.role == kAXMenuItemRole {
        guard let raw = try reader.read(row.node, kAXMenuItemCmdCharAttribute, budget: budget) else { continue }
        guard let character = raw as? String else { throw Refusal.unavailable }
        guard TextWrite.matches(character, key) || TextWrite.matches(character, key.uppercased()) else { continue }
        guard let flags = try reader.read(row.node, kAXMenuItemCmdModifiersAttribute, budget: budget) as? NSNumber,
          CFGetTypeID(flags) == CFNumberGetTypeID(), let mask = Int(exactly: flags)
        else { throw Refusal.unavailable }
        guard mask == 0 else { continue }
        guard target == nil else { throw Refusal.ambiguous }
        target = row.node
      }
      guard let target else { throw Refusal.unavailable }
      try reader.checkOwner(target, budget: budget)
      guard let enabled = try reader.read(target, kAXEnabledAttribute, budget: budget) as? NSNumber,
        CFGetTypeID(enabled) == CFBooleanGetTypeID(), enabled.boolValue, try pressable(target)
      else { throw Refusal.forbidden }
      try budget.spend(0)
      return target
    } catch let failure as AXTreeReader<Node>.BranchFailure {
      throw failure.reason
    }
  }

  // App menus have no AXWindow. Require the real reverse parent at every
  // step and a menu-only role chain. Never synthesize document ancestry.
  private func menuRows(_ reader: AXTreeReader<Node>, depth: Int, room: Int, budget: AXReadBudget)
    throws -> AXSnapshot<(TreeIdentity<Node>, Int)>
  {
    var result = AXSnapshot<(TreeIdentity<Node>, Int)>(controls: [])
    guard let menu else { return result }
    guard room > 0 else { result.limits = ["elements"]; return result }
    var seen = Set(roots)
    guard seen.insert(menu).inserted else { throw Refusal.stale }
    var queue: [(Node, Node?, String, Int)] = [(menu, nil, kAXMenuBarRole, 0)]
    do {
      while result.controls.count < queue.count {
        let (node, parent, expected, level) = queue[result.controls.count]
        try reader.checkOwner(node, budget: budget)
        func read(_ name: String) throws -> Any? { try reader.read(node, name, budget: budget) }
        guard try read(kAXRoleAttribute) as? String == expected, try read(kAXWindowAttribute) == nil,
          try read(kAXSubroleAttribute) as? String != kAXSecureTextFieldSubrole,
          try parent == nil || read(kAXParentAttribute) as? Node == parent else { throw Refusal.stale }
        result.controls.append((TreeIdentity(node: node, role: expected, parent: parent), level))
        guard let raw = try read(kAXChildrenAttribute) else { continue }
        guard let children = raw as? [Node] else { throw Refusal.unavailable }
        let childRole = expected == kAXMenuBarRole ? kAXMenuBarItemRole
          : expected == kAXMenuRole ? kAXMenuItemRole : kAXMenuRole
        for child in children {
          guard level < depth, queue.count < room else {
            result.limits.append(level == depth ? "depth" : "elements")
            break
          }
          guard seen.insert(child).inserted else { throw Refusal.stale }
          queue.append((child, node, childRole, level + 1))
        }
      }
    } catch let failure as AXTreeReader<Node>.BranchFailure {
      throw failure.reason
    }
    return result
  }
}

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

extension AXUIElement {
  func linkedElement(_ name: String, budget: AXReadBudget) throws -> AXUIElement? {
    guard let raw = try checkedRead(name, budget: budget) else { return nil }
    guard CFGetTypeID(raw) == AXUIElementGetTypeID() else { throw Refusal.unavailable }
    return (raw as! AXUIElement)
  }

  func rootSources(windows: [AXUIElement]? = nil, budget: AXReadBudget) throws -> AXRootSources<AXUIElement> {
    func list(_ name: String) throws -> [AXUIElement] {
      guard let raw = try checkedRead(name, budget: budget) else { return [] }
      guard let items = raw as? [AXUIElement] else { throw Refusal.unavailable }
      return items
    }
    return try AXRootSources(appChildren: list(kAXChildrenAttribute),
      windows: windows ?? list(kAXWindowsAttribute),
      focused: linkedElement(kAXFocusedWindowAttribute, budget: budget))
  }

  func ownedRole(pid: pid_t, budget: AXReadBudget) throws -> String? {
    try budget.spend()
    var actual: pid_t = 0
    try requireAXSuccess(AXUIElementGetPid(self, &actual))
    guard actual == pid else { return nil }
    guard let role = try checkedRead(kAXRoleAttribute, budget: budget) as? String,
      !role.isEmpty else { throw Refusal.unavailable }
    return role
  }
}

extension WindowRef {
  func treeRoots(includeMenus: Bool, budget: AXReadBudget) throws -> AXReadScope<AXUIElement> {
    let app = AXUIElementCreateApplication(owner.pid)
    let sources = try app.rootSources(budget: budget)
    let menu = includeMenus ? try app.linkedElement(kAXMenuBarAttribute, budget: budget) : nil
    if includeMenus && menu == nil { throw Refusal.unavailable }
    return try sources.scope(to: ax, application: app, menu: menu,
      ownedRole: { try $0.ownedRole(pid: owner.pid, budget: budget) },
      links: { node in
        try (node.linkedElement(kAXParentAttribute, budget: budget),
          node.linkedElement(kAXWindowAttribute, budget: budget))
      },
      children: { node in
        try WindowRef(owner: owner, ax: node).reader.windowChildren(budget: budget)
      })
  }
}
