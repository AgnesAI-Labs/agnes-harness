import ApplicationServices
import Foundation

struct AXPermissionDenied: Error {}

func requireAXSuccess(_ status: AXError) throws {
  switch status {
  case .success: return
  case .apiDisabled: throw AXPermissionDenied()
  case .invalidUIElement: throw Refusal.stale
  default: throw Refusal.unavailable
  }
}

// Missing optional attributes are normal. A failed read is never evidence of absence.
func axValue<T>(_ response: (AXError, T?)) throws -> T? {
  let (status, value) = response
  if status == .attributeUnsupported || status == .noValue { return nil }
  try requireAXSuccess(status)
  guard let value else { throw Refusal.unavailable }
  return value
}

func selectionAttribute(_ role: String) -> String? {
  switch role {
  case kAXTableRole, kAXOutlineRole: return kAXSelectedRowsAttribute
  case kAXListRole: return kAXSelectedChildrenAttribute
  default: return nil
  }
}

typealias AXSnapshot<Element> = AXReadResult<[Element]>

struct AXReadResult<Rows> {
  var controls: Rows
  var hasUnreadableElements = false
  var limits = [String]()
  var complete: Bool { !hasUnreadableElements && limits.isEmpty }
}

final class AXReadBudget {
  private(set) var calls: Int
  var reserved = 0
  let deadline: ContinuousClock.Instant
  let check: () throws -> Void

  init(
    calls: Int = .max, deadline: ContinuousClock.Instant = .now + .seconds(2),
    check: @escaping () throws -> Void = {}
  ) {
    self.calls = calls
    self.deadline = deadline
    self.check = check
  }

  func spend(_ cost: Int = 1) throws {
    try Task.checkCancellation()
    try check()
    // A partial traversal still needs time for the mandatory final window
    // validation. A slow AX call can exhaust even that reserve, which fails closed.
    let limit = reserved > 0 ? deadline - .milliseconds(350) : deadline
    guard calls - reserved >= cost, ContinuousClock.now < limit else { throw Exhausted() }
    calls -= cost
  }

  struct Exhausted: Error {}
}

enum AXTraversal {
  static let maxElements = 100_000
  static let maxDepth = 512

  static func validate(depth: Int, limit: Int) throws {
    guard (1...maxDepth).contains(depth), (1...maxElements).contains(limit)
    else { throw Refusal.forbidden }
  }
}

struct AXTreeReader<Node: Hashable> {
  let root: Node
  let verify: (Node) -> AXError
  let attribute: (Node, String) -> (AXError, Any?)
  var count: (Node) -> (AXError, Int?)
  var range: (Node, Range<Int>) -> (AXError, [Node]?)

  // Only an AX failure can be local to one branch. Never catch an error from the
  // lease check as a local failure, even when it has the same refusal code.
  struct BranchFailure: Error {
    let reason: Refusal
    init(_ reason: Refusal = .unavailable) { self.reason = reason }
  }

  func value<T>(_ response: (AXError, T?)) throws -> T? {
    do { return try axValue(response) } catch let refusal as Refusal {
      throw BranchFailure(refusal)
    }
  }

  private func children(
    _ node: Node, room: Int, budget: AXReadBudget, required: Bool = false, preferred: Node? = nil,
    collection: Bool = false, excluding seen: Set<Node>? = nil
  )
    throws
    -> (nodes: [Node], total: Int, repeated: Bool)
  {
    // Prefer slices on virtualized collections. Never materialize a whole large
    // list just to verify the selected child or a depth cutoff.
    var knownSize: Int?
    if collection {
      try budget.spend()
      let response = count(node)
      if response.0 != .failure && response.0 != .cannotComplete {
        knownSize = try value(response)
        if let knownSize, knownSize < 0 { throw BranchFailure() }
      }
    }
    let raw: (AXError, Any?)
    if (knownSize ?? 0) > room {
      raw = (.cannotComplete, nil)
    } else {
      try budget.spend()
      raw = attribute(node, kAXChildrenAttribute)
    }
    guard raw.0 == .failure || raw.0 == .cannotComplete else {
      guard let list = try value(raw) else {
        if required || (knownSize ?? 0) > 0 { throw BranchFailure() }
        return ([], 0, false)
      }
      guard let nodes = list as? [Node] else { throw BranchFailure() }
      if let knownSize, knownSize != nodes.count { throw BranchFailure() }
      guard let seen else { return (Array(nodes.prefix(room)), nodes.count, false) }
      var siblings = Set<Node>()
      var repeated = false
      var chosen = [Node]()
      for (offset, child) in nodes.enumerated() {
        if offset.isMultiple(of: 256) { try budget.spend(0) }
        if seen.contains(child) || !siblings.insert(child).inserted {
          repeated = true
          continue
        }
        if chosen.count == room { break }
        chosen.append(child)
      }
      if let preferred, room > 0, chosen.count == room, !seen.contains(preferred), !chosen.contains(preferred),
        nodes.contains(preferred) {
        chosen[room - 1] = preferred
      }
      return (chosen, siblings.count, repeated)
    }

    func size() throws -> Int {
      try budget.spend()
      guard let n = try value(count(node)), n >= 0 else { throw BranchFailure() }
      return n
    }
    let total = try knownSize ?? size()
    guard total >= 0 else { throw BranchFailure() }
    var slices = [(Range<Int>, [Node])]()
    var focus: Node?
    var chosen = [Node]()
    var siblings = Set<Node>()
    var duplicates = 0
    var holes = 0
    // A failed large range may split down to individual children. Bound the
    // extra search and leave calls to recheck the count and each saved slice.
    var probes = 64
    var canProbe: Bool {
      focus == nil && probes > 0 && budget.calls - budget.reserved >= slices.count + 3
    }
    func collect(_ indices: Range<Int>, searching: Bool = false) throws {
      guard !indices.isEmpty else { return }
      if searching {
        guard canProbe else { return }
        probes -= 1
      }
      try budget.spend()
      let response = range(node, indices)
      if response.0 == .failure || response.0 == .cannotComplete {
        guard indices.count > 1 else {
          if !searching { holes += 1 }
          return
        }
        let middle = indices.lowerBound + indices.count / 2
        try collect(indices.lowerBound..<middle, searching: searching)
        try collect(middle..<indices.upperBound, searching: searching)
        return
      }
      guard let nodes = try value(response), nodes.count == indices.count else {
        throw BranchFailure()
      }
      if searching {
        guard let preferred, let match = nodes.first(where: { $0 == preferred }) else { return }
        focus = match
      } else if let seen {
        for (offset, child) in nodes.enumerated() {
          if offset.isMultiple(of: 256) { try budget.spend(0) }
          if seen.contains(child) || !siblings.insert(child).inserted {
            duplicates += 1
          } else {
            chosen.append(child)
          }
        }
      } else {
        chosen.append(contentsOf: nodes)
      }
      slices.append((indices, nodes))
    }
    // Unreadable slots cost one visit. A cycle or repeated object costs none.
    // Keep the original intervals until their membership has been replayed.
    var next = 0
    while next < total && chosen.count + holes < room {
      let end = next + min(total - next, room - chosen.count - holes)
      try collect(next..<end)
      next = end
    }
    if let preferred, room > holes, seen?.contains(preferred) != true, !chosen.contains(preferred) {
      // AXIndex is only a hint. Match the actual child in this window and
      // replay the range below, even if the provider recycles a row object.
      if collection && canProbe {
        try budget.spend(2)
        let verified = try value((verify(preferred), true))
        try budget.spend()
        if verified == true, try value(attribute(preferred, kAXWindowAttribute)) as? Node == root {
          try budget.spend()
          let hint = attribute(preferred, kAXIndexAttribute)
          if hint.0 == .apiDisabled { throw AXPermissionDenied() }
          if hint.0 == .success, let index = hint.1 as? Int, index >= next && index < total {
            try collect(index..<(index + 1), searching: true)
          }
        } else {
          probes = 0
        }
      }
      while next < total && canProbe {
        let end = next + min(64, total - next)
        try collect(next..<end, searching: true)
        next = end
      }
      if let focus {
        if chosen.count + holes == room { chosen.removeLast() }
        chosen.append(focus)
      }
    }
    // The list may have shifted between calls, even if its length did not change.
    // Publish only actual node identities, never a saved positional reference.
    guard try size() == total else { throw BranchFailure() }
    for (indices, nodes) in slices {
      try budget.spend()
      guard try value(range(node, indices)) == nodes else { throw BranchFailure() }
    }
    return (chosen, total - duplicates, duplicates > 0)
  }

  func windowChildren(budget: AXReadBudget) throws -> [Node] {
    do {
      let list = try children(root, room: AXTraversal.maxElements, budget: budget, required: true)
      guard list.nodes.count == list.total else { throw Refusal.unavailable }
      return list.nodes
    } catch let failure as BranchFailure {
      throw failure.reason
    }
  }

  func snapshot<Element>(
    depth: Int, limit: Int, budget: AXReadBudget = AXReadBudget(),
    focusPath: [Node] = [], make: (Node, String, Int) -> Element
  ) throws -> AXSnapshot<Element> {
    try project(depth: depth, limit: limit, budget: budget, focusPath: focusPath, positions: false) {
      row, level, _ in make(row.node, row.role, level)
    }
  }

  // Schedule a focused child ahead of its siblings without copying the
  // complete ancestor path into every entry or changing its published order.
  private struct Visit {
    let node: Node
    let parent: Int?
    let depth: Int
    var children = 0..<0
    var wholeList = false
    var position: AXPosition<Node>?
    var evidence: TreeIdentity<Node>?
  }

  func project<Element>(
    depth: Int, limit: Int, budget: AXReadBudget, focusPath: [Node],
    make: (TreeIdentity<Node>, Int) -> Element
  ) throws -> AXSnapshot<Element> {
    try project(depth: depth, limit: limit, budget: budget, focusPath: focusPath) {
      row, level, _ in make(row, level)
    }
  }

  func project<Element>(
    depth: Int, limit: Int, budget: AXReadBudget, focusPath: [Node], positions: Bool = true,
    make: (TreeIdentity<Node>, Int, AXPosition<Node>?) -> Element
  ) throws -> AXSnapshot<Element> {
    try AXTraversal.validate(depth: depth, limit: limit)
    // Reserve slots only for the chain back to this root. Every edge must
    // still occur in the actual children of a fully verified parent.
    let path = Array(focusPath.prefix(min(depth, limit - 1)))
    var reserved = path.count
    var visits = [Visit(node: root, parent: nil, depth: 0)]
    var seen: Set<Node> = [root]
    var queue = [0]
    var missing = 0
    var result = AXSnapshot<Element>(controls: [])
    var index = 0
    while index < queue.count {
      let slot = queue[index]
      let node = visits[slot].node
      let level = visits[slot].depth
      let parent = visits[slot].parent.map { visits[$0].node }
      index += 1
      func read(_ name: String) throws -> Any? {
        try budget.spend()
        return try value(attribute(node, name))
      }
      var verified: TreeIdentity<Node>?
      do {
        try budget.spend(2)  // PID and messaging timeout
        guard try value((verify(node), true)) == true,
          try level == 0 || read(kAXWindowAttribute) as? Node == root,
          let role = try read(kAXRoleAttribute) as? String, !role.isEmpty
        else { throw BranchFailure(.stale) }
        // Never descend through an unverified ancestor or issue a control for it.
        if let raw = try read(kAXSubroleAttribute) {
          guard let subrole = raw as? String, subrole != kAXSecureTextFieldSubrole else {
            throw BranchFailure(.stale)
          }
        }
        if level > 0 {
          guard try read(kAXParentAttribute) as? Node == parent else { throw BranchFailure(.stale) }
        }
        var evidence = TreeIdentity(node: node, role: role, parent: parent)
        if role == kAXRowRole,
          let id = try read(kAXIdentifierAttribute) as? String, id.utf8.count <= 512
        {
          evidence.rowID = Data(id.utf8)
        }
        let onPath = level < path.count && (level == 0 || node == path[level - 1])
        var preferred = onPath ? path[level] : nil
        if onPath { reserved = path.count - level - 1 }
        let room = level < depth ? max(0, limit - queue.count - reserved - missing) : 0
        let selection = selectionAttribute(role)
        if let selection {
          do {
            if let raw = try read(selection) {
              guard let selected = raw as? [Node] else { throw BranchFailure() }
              evidence.selection = selected
              if selected.count == 1 && node == focusPath.last && level < depth {
                preferred = selected.first
              }
              if selected.count > 1 { result.hasUnreadableElements = true }
            }
          } catch let failure as BranchFailure {
            if failure.reason == .stale { throw failure }
            result.hasUnreadableElements = true
          }
        }
        verified = evidence
        // A focused collection can consume the last slot with a pending
        // sibling. Replace it only when its unique selection is verified.
        let borrow = preferred != nil && room == 0 && level < depth && index < queue.count
        let list = try children(
          node, room: borrow ? 1 : room, budget: budget, preferred: preferred,
          collection: selection != nil, excluding: seen)
        if let selection, let selected = evidence.selection, preferred != nil,
          try read(selection) as? [Node] != selected
        {
          throw BranchFailure(.stale)
        }
        let found = preferred.map { list.nodes.contains($0) } ?? false
        if borrow && found { queue.removeLast() }
        if preferred != nil && !found {
          reserved = 0
          result.hasUnreadableElements = true
        }
        if list.total > room {
          let reason = level == depth ? "depth" : "elements"
          if !result.limits.contains(reason) { result.limits.append(reason) }
        }
        let gaps = max(0, min(room, list.total) - list.nodes.count)
        missing += gaps
        if list.repeated || gaps > 0 { result.hasUnreadableElements = true }
        let start = visits.count
        for child in list.nodes where !borrow || found {
          if !seen.insert(child).inserted {
            result.hasUnreadableElements = true
          } else {
            // Reserve time as well as node slots for the verified focus chain.
            let entry = visits.count
            visits.append(Visit(node: child, parent: slot, depth: level + 1))
            if child == preferred { queue.insert(entry, at: index) } else { queue.append(entry) }
          }
        }
        visits[slot].children = start..<visits.count
        // The ordinal in a deduplicated prefix or a recovered list with
        // gaps is not an AX position. A preferred tail is no exception.
        visits[slot].wholeList = !list.repeated && visits.count - start == list.total
      } catch let failure as BranchFailure {
        if level == 0 { throw failure.reason }
        result.hasUnreadableElements = true
        // The receiver can become invalid even after its role was verified.
        if failure.reason == .stale { continue }
      } catch is AXReadBudget.Exhausted {
        guard visits[0].evidence != nil else { throw Refusal.unavailable }
        result.hasUnreadableElements = true
        break
      }
      visits[slot].evidence = verified
    }
    try Task.checkCancellation()
    try budget.check()
    // Scheduling must not turn a focus change into a sibling reorder.
    var order = [0]
    index = 0
    var checking = positions
    while index < order.count {
      let slot = order[index]
      let visit = visits[slot]
      index += 1
      guard let evidence = visit.evidence else { continue }
      if index.isMultiple(of: 256) {
        try Task.checkCancellation()
        try budget.check()
      }
      if checking, visit.wholeList, !visit.children.isEmpty,
        slot == 0 ? evidence.role == kAXWindowRole : visit.position != nil {
        do {
          let nodes = try verifiedSiblings(in: visit.node, budget: budget, expectedCount: visit.children.count)
          guard visits[visit.children].lazy.map(\.node).elementsEqual(nodes)
          else { throw BranchFailure(.stale) }
          let group = AXPosition<Node>.Siblings(parent: evidence, path: visit.position, nodes: nodes)
          for (offset, child) in visit.children.enumerated() {
            if offset.isMultiple(of: 256) { try budget.spend(0) }
            visits[child].position = AXPosition(siblings: group, index: offset)
          }
        } catch is BranchFailure {
          result.hasUnreadableElements = true
        } catch is AXReadBudget.Exhausted {
          result.hasUnreadableElements = true
          checking = false
        }
      }
      result.controls.append(make(evidence, visit.depth, visit.position))
      order.append(contentsOf: visit.children)
    }
    if !TreeIdentity.reliable(order.compactMap { visits[$0].evidence }) { result.hasUnreadableElements = true }
    result.limits.sort()
    return result
  }
}

extension WindowRef {
  var reader: AXTreeReader<AXUIElement> {
    AXTreeReader(
      root: ax,
      verify: { node in
        var pid: pid_t = 0
        let status = AXUIElementGetPid(node, &pid)
        guard status == .success else { return status }
        guard pid == owner.pid else { return .invalidUIElement }
        return AXUIElementSetMessagingTimeout(node, 0.25)
      },
      attribute: { node, name in
        if name == kAXSelectedRowsAttribute || name == kAXSelectedChildrenAttribute {
          return node.selectionSample(name)
        }
        var raw: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(node, name as CFString, &raw)
        if status == .success, name == kAXWindowAttribute || name == kAXParentAttribute, let raw,
          CFGetTypeID(raw) != AXUIElementGetTypeID()
        {
          return (.illegalArgument, nil)
        }
        return (status, raw)
      },
      count: { node in
        var size = 0
        let status = AXUIElementGetAttributeValueCount(
          node, kAXChildrenAttribute as CFString, &size)
        return (status, size)
      },
      range: { node, indices in
        var raw: CFArray?
        let status = AXUIElementCopyAttributeValues(
          node, kAXChildrenAttribute as CFString, indices.lowerBound, indices.count, &raw)
        return (status, raw as? [AXUIElement])
      })
  }
}

// One item is useful for localization. A second establishes ambiguity without
// reading an unbounded selection. No selected object is exposed by this query.
extension AXUIElement {
  func selectionSample(_ name: String) -> (AXError, [AXUIElement]?) {
    var values: CFArray?
    let status = AXUIElementCopyAttributeValues(self, name as CFString, 0, 2, &values)
    return (status, values as? [AXUIElement])
  }
}
