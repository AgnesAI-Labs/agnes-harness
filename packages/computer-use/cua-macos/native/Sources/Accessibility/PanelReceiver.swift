import AppKit
import Security

// A veto on the host's input path. None of these facts grant a route to a
// service process, and no AX object or approval survives this check.
struct PanelReceiver<Node: Hashable> {
  var pid: (Node) throws -> pid_t
  var role: (Node) throws -> String
  var parent: (Node) throws -> Node?
  var identifier: (Node) throws -> String?
  var number: (Node) throws -> CGWindowID?
  var children: (Node) throws -> [Node]
  var serverOwner: (CGWindowID) throws -> pid_t
  var started: (pid_t) throws -> UInt64
  var requireSystemService: (pid_t) throws -> Void
  var serviceFocus: (pid_t) throws -> (window: Node, control: Node)

  private static var panelLimit: Int { 100 }

  private func ancestry(_ first: Node, owner: pid_t, maxNodes: Int,
    until: (Node, String, Int) throws -> Bool) throws {
    var seen = Set<Node>()
    var current = first
    for level in 1...maxNodes {
      guard seen.insert(current).inserted, try pid(current) == owner else { throw Refusal.stale }
      let kind = try role(current)
      if try until(current, kind, level) { return }
      guard level < maxNodes, kind != kAXApplicationRole, let next = try parent(current)
      else { throw Refusal.stale }
      current = next
    }
    throw Refusal.stale
  }

  func requireHost(_ host: AXWindowBinding<Node>, focusedWindow: Node, target: Node, focus: Node? = nil) throws {
    guard host.pid > 1, host.launched > 0, try started(host.pid) == host.launched,
      try pid(host.element) == host.pid, try role(host.element) == kAXWindowRole
    else { throw Refusal.stale }
    var inspected = Set<Node>()
    var panel: Node?
    func inspect(_ node: Node, _ kind: String) throws {
      guard kind == kAXWindowRole || kind == kAXSheetRole, inspected.insert(node).inserted,
        let name = try identifier(node), name == "open-panel" || name == "save-panel"
      else { return }
      guard panel == nil else { throw Refusal.ambiguous }
      panel = node
    }
    try inspect(host.element, kAXWindowRole)
    var focusRoot = host.element
    var longest = 0
    func walk(_ start: Node, to root: Node, checkingWindow: Bool = false) throws {
      // AX depth counts edges from the root at zero. The panel limit counts
      // visited nodes, including the prefix before a panel became visible.
      let limit = panel == nil ? AXTraversal.maxDepth + 1 : Self.panelLimit
      try ancestry(start, owner: host.pid, maxNodes: limit) { node, kind, level in
        longest = max(longest, level)
        try inspect(node, kind)
        if panel != nil {
          guard focusRoot == host.element, longest <= Self.panelLimit,
            level < Self.panelLimit || node == root else { throw Refusal.stale }
        }
        if node == root { return true }
        guard kind == kAXWindowRole, node != panel else { return false }
        // A background action can leave focus in a sibling document. Only
        // the focus control may terminate there, never the requested target.
        guard checkingWindow, node == focusedWindow, panel == nil,
          let app = try parent(node), try pid(app) == host.pid, try role(app) == kAXApplicationRole
        else { throw Refusal.stale }
        focusRoot = node
        return true
      }
    }
    try walk(focusedWindow, to: host.element, checkingWindow: true)
    if let focus { try walk(focus, to: focusRoot) }
    // A focused editor needs only one walk, but a sibling's focus can
    // never prove that the same object belongs to the requested window.
    if target == focus {
      guard focusRoot == host.element else { throw Refusal.stale }
    } else if target != host.element {
      try walk(target, to: host.element)
    }
    guard try started(host.pid) == host.launched else { throw Refusal.stale }
    guard let panel else { return }
    try verifyPanel(panel, host: host)
    // Even a verified system receiver needs a distinct operation-bound grant
    // for file selection, save confirmation or overwrite. No such grant is
    // supplied by the current host call. Never fall back to the host PID.
    throw Refusal.forbidden
  }

  // Replay the mapping as well as the AX objects. An unchanged proxy can
  // start referring to a different WindowServer window during verification.
  private func mapping(_ panel: Node, host: AXWindowBinding<Node>) throws
    -> (local: CGWindowID, children: [Node], pid: pid_t, id: CGWindowID)
  {
    guard let original = host.number, original != 0, let local = try number(panel), local != 0
    else { throw Refusal.unavailable }
    guard try number(host.element) == original, try serverOwner(original) == host.pid,
      try serverOwner(local) == host.pid else { throw Refusal.stale }
    let list = try children(panel)
    var remote: (pid: pid_t, id: CGWindowID)?
    for child in list {
      let childPID = try pid(child)
      guard let id = try number(child), id != 0 else {
        guard childPID == host.pid else { throw Refusal.unavailable }
        let kind = try role(child)
        guard kind != kAXWindowRole, kind != kAXSheetRole else { throw Refusal.unavailable }
        continue
      }
      let owner = try serverOwner(id)
      guard owner > 1, childPID == host.pid || childPID == owner else { throw Refusal.stale }
      if owner == host.pid { continue }
      if let remote, remote.pid != owner || remote.id != id { throw Refusal.ambiguous }
      remote = (owner, id)
    }
    guard let remote else { throw Refusal.unavailable }
    return (local, list, remote.pid, remote.id)
  }

  private func verifyPanel(_ panel: Node, host: AXWindowBinding<Node>) throws {
    let remote = try mapping(panel, host: host)
    let generation = try started(remote.pid)
    guard generation > 0 else { throw Refusal.stale }
    try requireSystemService(remote.pid)
    guard try started(remote.pid) == generation else { throw Refusal.stale }
    let focus = try serviceFocus(remote.pid)
    var receiver: Node?
    for start in [focus.window, focus.control] {
      try ancestry(start, owner: remote.pid, maxNodes: Self.panelLimit) { node, kind, _ in
        guard kind == kAXWindowRole || kind == kAXSheetRole else { return false }
        guard try number(node) == remote.id, receiver == nil || receiver == node
        else { throw Refusal.stale }
        receiver = node
        return true
      }
    }
    guard try mapping(panel, host: host) == remote,
      try started(host.pid) == host.launched, try started(remote.pid) == generation,
      try serviceFocus(remote.pid) == focus, try started(remote.pid) == generation
    else { throw Refusal.stale }
  }
}

extension WindowRef {
  func panelReceiver(_ budget: AXReadBudget) -> PanelReceiver<AXUIElement> {
    PanelReceiver(
      pid: { node in
        try budget.spend()
        var pid: pid_t = 0
        try requireAXSuccess(AXUIElementGetPid(node, &pid))
        return pid
      },
      role: { node in
        guard let role = try node.checkedRead(kAXRoleAttribute, budget: budget) as? String, !role.isEmpty
        else { throw Refusal.unavailable }
        return role
      },
      parent: { try $0.linkedElement(kAXParentAttribute, budget: budget) },
      identifier: { node in
        guard let value = try node.checkedRead(kAXIdentifierAttribute, budget: budget) else { return nil }
        guard let identifier = value as? String else { throw Refusal.unavailable }
        return identifier
      },
      number: { node in
        try requireAXSuccess(AXUIElementSetMessagingTimeout(node, budget.timeout(cost: 1)))
        let number = receiverNumber(node)
        try budget.spend(0)
        return number
      },
      children: { panel in
        try WindowRef(owner: owner, ax: panel).reader.windowChildren(budget: budget)
      },
      serverOwner: { id in
        try budget.spend()
        guard let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [Object],
          rows.count == 1, rows[0][kCGWindowNumber as String] as? CGWindowID == id,
          let pid = rows[0][kCGWindowOwnerPID as String] as? pid_t, pid > 1
        else { throw Refusal.unavailable }
        return pid
      },
      started: { pid in
        try budget.spend()
        guard let start = ProcessRef.started(pid) else { throw Refusal.stale }
        return start
      },
      requireSystemService: { pid in
        try budget.spend()
        // Validate the running guest. A bundle string, path or third-party
        // Developer ID certificate cannot establish an Apple system service.
        let flags = SecCSFlags()
        let attributes = [kSecGuestAttributePid as String: NSNumber(value: pid)]
        let rule = #"anchor apple and identifier "com.apple.appkit.xpc.openAndSavePanelService""#
        var requirement: SecRequirement?
        var code: SecCode?
        guard SecRequirementCreateWithString(rule as CFString, flags, &requirement) == errSecSuccess,
          let requirement,
          SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, flags, &code) == errSecSuccess,
          let code, SecCodeCheckValidity(code, flags, requirement) == errSecSuccess
        else { throw Refusal.stale }
        try budget.spend(0)
      },
      serviceFocus: { pid in
        let application = AXUIElementCreateApplication(pid)
        guard let window = try application.linkedElement(kAXFocusedWindowAttribute, budget: budget),
          let control = try application.linkedElement(kAXFocusedUIElementAttribute, budget: budget)
        else { throw Refusal.stale }
        return (window, control)
      })
  }
}
