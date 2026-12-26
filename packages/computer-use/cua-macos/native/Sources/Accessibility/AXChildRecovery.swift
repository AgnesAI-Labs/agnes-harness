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
  private(set) var recoveryCalls: Int
  private let now: () -> ContinuousClock.Instant
  private var recoveryTime: Duration = .milliseconds(3000)
  private var recoveryEnd: ContinuousClock.Instant?
  var inRecovery: Bool { recoveryEnd != nil }
  // A short wait may have less time than a normal snapshot reserves for
  // window validation. Each poll must leave room for both reads and checks.
  private var polling = false
  private var validationTime: Duration = .milliseconds(350)
  var reserved = 0 {
    didSet {
      if polling && reserved > 0 {
        validationTime = min(.milliseconds(350), max(.zero, now().duration(to: deadline) / 2))
      }
    }
  }

  static func wait(limit: Int, deadline: ContinuousClock.Instant, check: @escaping () throws -> Void,
    now: @escaping () -> ContinuousClock.Instant = { .now }) -> AXReadBudget
  {
    let budget = AXReadBudget(recoveryCalls: limit, deadline: deadline, check: check, now: now)
    budget.polling = true
    return budget
  }
  let deadline: ContinuousClock.Instant
  let check: () throws -> Void

  init(
    calls: Int = .max, recoveryCalls: Int = AXTraversal.maxElements,
    deadline: ContinuousClock.Instant = .now + .seconds(2),
    check: @escaping () throws -> Void = {},
    now: @escaping () -> ContinuousClock.Instant = { .now }
  ) {
    self.calls = calls
    self.recoveryCalls = recoveryCalls
    self.now = now
    self.deadline = deadline
    self.check = check
  }

  @discardableResult
  func checkDeadline() throws -> ContinuousClock.Instant {
    try Task.checkCancellation()
    try check()
    let instant = now()
    guard instant < deadline else { throw Refusal.unavailable }
    return instant
  }

  private func remaining(charging cost: Int) throws -> Duration {
    let instant = try checkDeadline()
    let limit = reserved > 0 ? deadline - validationTime : deadline
    guard instant < limit else { throw Exhausted() }
    if let recoveryEnd {
      guard instant < recoveryEnd, recoveryCalls >= cost else { throw RecoveryExhausted() }
      recoveryCalls -= cost
      return instant.duration(to: min(limit, recoveryEnd))
    }
    guard calls - reserved >= cost else { throw Exhausted() }
    calls -= cost
    return instant.duration(to: limit)
  }

  // Charge elapsed monotonic time only inside a failed read's fallback or
  // replay. All parents and both passes draw on the same request budget.
  func recovering<T>(_ body: () throws -> T) throws -> T {
    if recoveryEnd != nil { return try body() }
    let start = now()
    recoveryEnd = start + recoveryTime
    defer {
      recoveryTime = max(.zero, recoveryTime - start.duration(to: now()))
      recoveryEnd = nil
    }
    try spend(0)
    let result = try body()
    try spend(0)
    return result
  }

  func spend(_ cost: Int = 1) throws {
    _ = try remaining(charging: cost)
  }

  func timeout(cost: Int = 0) throws -> Float {
    let parts = try remaining(charging: cost).components
    let seconds = Double(parts.seconds) + Double(parts.attoseconds) / 1e18
    return try AXMessaging.timeout(limit: min(AXMessaging.defaultTimeout, Float(seconds).nextDown))
  }

  struct Exhausted: Error {}
  struct RecoveryExhausted: Error {}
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
  var setTimeout: (Node, Float) -> AXError = { _, _ in .success }

  // Recompute the timeout on each message, including a replay on an object
  // previously used with a longer deadline. Do not publish late replies.
  func request<T>(_ node: Node, budget: AXReadBudget, cost: Int = 1,
    _ read: () -> (AXError, T?)) throws -> (AXError, T?)
  {
    try requireAXSuccess(setTimeout(node, budget.timeout(cost: cost)))
    try budget.spend(0)
    let response = read()
    if response.0 == .apiDisabled { throw AXPermissionDenied() }
    if response.0 == .invalidUIElement && budget.inRecovery { throw Refusal.stale }
    try budget.spend(0)
    return response
  }

  func read(_ node: Node, _ name: String, budget: AXReadBudget) throws -> Any? {
    try value(request(node, budget: budget) { attribute(node, name) })
  }

  func checkOwner(_ node: Node, budget: AXReadBudget) throws {
    guard try value(request(node, budget: budget, cost: 2) { (verify(node), true) }) == true
    else { throw BranchFailure(.stale) }
  }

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

  private typealias Child = (index: Int, node: Node)

  private struct Slice {
    let indices: Range<Int>
    let nodes: [Node]
    let recovered: Bool
  }

  private struct Replay {
    enum Source { case attribute, pages, recovery }
    let count: Int
    let source: Source
    var slices = [Slice]()
  }

  private struct ChildList {
    var entries = [Child]()
    var total = 0
    var repeated = false
    var gaps = [Range<Int>]()
    var replay: Replay?
    var exhausted = false
    var missing = 0

    mutating func invalidate(_ count: Int) {
      entries.removeAll()
      gaps = count > 0 ? [0..<count] : []
      replay = nil
    }

    mutating func miss(_ index: Int) {
      missing += 1
      if let last = gaps.last, last.upperBound == index {
        gaps[gaps.count - 1] = last.lowerBound..<(index + 1)
      } else {
        gaps.append(index..<(index + 1))
      }
    }
  }

  private func size(_ node: Node, budget: AXReadBudget) throws -> Int {
    guard let n = try value(request(node, budget: budget) { count(node) }), n >= 0
    else { throw BranchFailure() }
    return n
  }

  private func children(
    _ node: Node, room: Int, budget: AXReadBudget, required: Bool = false, preferred: Node? = nil,
    collection: Bool = false, excluding seen: Set<Node>? = nil
  ) throws -> ChildList {
    var knownSize: Int?
    if collection {
      let response = try request(node, budget: budget) { count(node) }
      if response.0 != .failure && response.0 != .cannotComplete {
        knownSize = try value(response)
        if let knownSize, knownSize < 0 { throw BranchFailure() }
      }
    }
    var list = ChildList()
    var siblings = Set<Node>()
    var duplicates = 0
    func append(_ child: Node, at index: Int) {
      if let seen, seen.contains(child) || !siblings.insert(child).inserted {
        list.repeated = true
        duplicates += 1
      } else if list.entries.count < room {
        list.entries.append((index, child))
      }
    }

    // Paging a known large collection is normal work. Only a failed AX
    // attribute or page permits (and pays for) smaller recovery requests.
    let paging = (knownSize ?? 0) > room
    if !paging {
      let raw = try request(node, budget: budget) { attribute(node, kAXChildrenAttribute) }
      if raw.0 != .failure && raw.0 != .cannotComplete {
        guard let value = try value(raw) else {
          if required || (knownSize ?? 0) > 0 { throw BranchFailure() }
          return list
        }
        guard let nodes = value as? [Node], knownSize == nil || knownSize == nodes.count else {
          throw BranchFailure()
        }
        for (offset, child) in nodes.enumerated() {
          if offset.isMultiple(of: 256) { try budget.spend(0) }
          append(child, at: offset)
          if offset + 1 - duplicates > room { break }
        }
        if let preferred, room > 0, list.entries.count == room, seen?.contains(preferred) != true,
          !list.entries.contains(where: { $0.node == preferred }), let index = nodes.firstIndex(of: preferred)
        {
          list.entries[room - 1] = (index, preferred)
        }
        list.total = nodes.count - duplicates
        if seen != nil, !list.entries.isEmpty, list.entries.count < nodes.count {
          list.replay = Replay(count: nodes.count, source: .attribute)
        }
        return list
      }
    }

    // An attribute failure needs a fresh count. A preceding virtual-list
    // sample cannot establish that the collection is still the same size.
    let total: Int
    if !paging {
      total = try budget.recovering { try size(node, budget: budget) }
      if let knownSize, knownSize != total { throw BranchFailure() }
    } else {
      guard let knownSize else { throw BranchFailure() }
      total = knownSize
    }
    var replay = Replay(count: total, source: paging ? .pages : .recovery)
    var focus: Child?
    var probes = 64
    var canProbe: Bool {
      focus == nil && probes > 0 && budget.calls - budget.reserved >= replay.slices.count + 3
    }
    func split(_ indices: Range<Int>, searching: Bool) throws {
      if indices.count <= 5 {
        for index in indices {
          try collect(index..<(index + 1), searching: searching, recovered: true)
        }
      } else {
        let middle = indices.lowerBound + indices.count / 2
        try collect(indices.lowerBound..<middle, searching: searching, recovered: true)
        try collect(middle..<indices.upperBound, searching: searching, recovered: true)
      }
    }
    func collect(_ indices: Range<Int>, searching: Bool = false, recovered: Bool) throws {
      if searching {
        guard canProbe else { return }
        probes -= 1
      }
      let response = try request(node, budget: budget) { range(node, indices) }
      if response.0 == .failure || response.0 == .cannotComplete {
        if indices.count == 1 {
          if !searching { list.miss(indices.lowerBound) }
        } else {
          try budget.recovering { try split(indices, searching: searching) }
        }
        return
      }
      guard let nodes = try value(response), nodes.count == indices.count else { throw BranchFailure() }
      if searching {
        guard let preferred, let offset = nodes.firstIndex(of: preferred) else { return }
        focus = (indices.lowerBound + offset, nodes[offset])
      } else {
        for (offset, child) in nodes.enumerated() {
          if offset.isMultiple(of: 256) { try budget.spend(0) }
          append(child, at: indices.lowerBound + offset)
        }
      }
      replay.slices.append(Slice(indices: indices, nodes: nodes, recovered: recovered))
    }
    func page(_ indices: Range<Int>, searching: Bool = false) throws {
      if !paging {
        try budget.recovering {
          if indices.count == total && total > 1 {
            try split(indices, searching: searching)
          } else {
            try collect(indices, searching: searching, recovered: true)
          }
        }
      } else {
        try collect(indices, searching: searching, recovered: false)
      }
    }

    do {
      var next = 0
      while next < total && list.entries.count + list.missing < room {
        let end = next + min(total - next, room - list.entries.count - list.missing)
        try page(next..<end)
        next = end
      }
      if let preferred, room > list.missing, seen?.contains(preferred) != true,
        !list.entries.contains(where: { $0.node == preferred })
      {
        // AXIndex is only a hint. Match the object and replay the original range.
        if collection && canProbe {
          try checkOwner(preferred, budget: budget)
          if try read(preferred, kAXWindowAttribute, budget: budget) as? Node == root {
            let hint = try request(preferred, budget: budget) { attribute(preferred, kAXIndexAttribute) }
            if hint.0 == .invalidUIElement { throw BranchFailure(.stale) }
            if hint.0 == .success, let index = hint.1 as? Int, index >= next && index < total {
              try page(index..<(index + 1), searching: true)
            }
          } else {
            probes = 0
          }
        }
        while next < total && canProbe {
          let end = next + min(64, total - next)
          try page(next..<end, searching: true)
          next = end
        }
        if let focus {
          if list.entries.count + list.missing == room { list.entries.removeLast() }
          list.entries.append(focus)
        }
      }
      list.replay = replay
    } catch is AXReadBudget.RecoveryExhausted {
      // Do not charge unvisited slots or publish slices we cannot replay.
      list.invalidate(total)
      list.exhausted = true
    } catch let failure as BranchFailure where failure.reason == .unavailable && !required {
      // A short read cannot establish even the offsets of its returned prefix.
      list.invalidate(total)
    }
    list.total = total - duplicates
    return list
  }

  private func replay(_ saved: Replay, in node: Node, budget: AXReadBudget,
    children: ArraySlice<Visit> = []) throws
  {
    if saved.source == .attribute {
      guard let nodes = try read(node, kAXChildrenAttribute, budget: budget) as? [Node],
        nodes.count == saved.count else { throw BranchFailure() }
      for (offset, child) in children.enumerated() {
        if offset.isMultiple(of: 256) { try budget.spend(0) }
        guard let index = child.originalIndex, nodes.indices.contains(index), nodes[index] == child.node
        else { throw BranchFailure() }
      }
      return
    }
    // Check opposite ends first to catch shifts between adjacent slices.
    for slice in saved.slices.reversed() {
      func compare() throws {
        let reply = try request(node, budget: budget) { range(node, slice.indices) }
        guard try value(reply) == slice.nodes else { throw BranchFailure() }
      }
      if slice.recovered { try budget.recovering(compare) } else { try compare() }
    }
    let latest = try saved.source == .recovery
      ? budget.recovering { try size(node, budget: budget) }
      : size(node, budget: budget)
    guard latest == saved.count else { throw BranchFailure() }
  }

  func windowChildren(budget: AXReadBudget) throws -> [Node] {
    do {
      let role = try checkedRole(root, budget: budget)
      let list = try children(root, room: AXTraversal.maxElements, budget: budget, required: true)
      guard !list.exhausted, list.entries.count == list.total else { throw Refusal.unavailable }
      if let saved = list.replay { try replay(saved, in: root, budget: budget) }
      guard try checkedRole(root, budget: budget) == role else { throw Refusal.stale }
      return list.entries.map(\.node)
    } catch let failure as BranchFailure {
      throw failure.reason
    } catch is AXReadBudget.RecoveryExhausted {
      throw Refusal.unavailable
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
    var originalIndex: Int?
    var children = 0..<0
    var wholeList = false
    var replay: Replay?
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
    func recoveryLimit() {
      result.hasUnreadableElements = true
      if !result.limits.contains("recovery") { result.limits.append("recovery") }
    }
    var index = 0
    while index < queue.count {
      let slot = queue[index]
      let node = visits[slot].node
      let level = visits[slot].depth
      let parent = visits[slot].parent.map { visits[$0].node }
      index += 1
      func read(_ name: String) throws -> Any? {
        try self.read(node, name, budget: budget)
      }
      var verified: TreeIdentity<Node>?
      do {
        let role = try checkedRole(node, budget: budget)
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
        let found = list.entries.contains { $0.node == preferred }
        if borrow && found { queue.removeLast() }
        if preferred != nil && !found {
          reserved = 0
          result.hasUnreadableElements = true
        }
        if list.total > room {
          let reason = level == depth ? "depth" : "elements"
          if !result.limits.contains(reason) { result.limits.append(reason) }
        }
        missing += min(room, list.missing)
        if list.repeated || !list.gaps.isEmpty { result.hasUnreadableElements = true }
        if list.exhausted { recoveryLimit() }
        verified?.unreadableChildRanges = list.gaps
        if positions || list.replay?.source != .attribute { visits[slot].replay = list.replay }
        let start = visits.count
        for (offset, child) in list.entries where !borrow || found {
          if !seen.insert(child).inserted {
            result.hasUnreadableElements = true
          } else {
            // Reserve time as well as node slots for the verified focus chain.
            let entry = visits.count
            visits.append(Visit(node: child, parent: slot, depth: level + 1, originalIndex: offset))
            if child == preferred { queue.insert(entry, at: index) } else { queue.append(entry) }
          }
        }
        visits[slot].children = start..<visits.count
        // The ordinal in a deduplicated prefix or a recovered list with
        // gaps is not an AX position. A preferred tail is no exception.
        visits[slot].wholeList = !list.exhausted && !list.repeated && visits.count - start == list.total
      } catch is AXReadBudget.RecoveryExhausted {
        recoveryLimit()
        verified?.childCountUnknown = true
        if level < path.count && (level == 0 || node == path[level - 1]) { reserved = 0 }
      } catch let failure as BranchFailure {
        if level == 0 { throw failure.reason }
        result.hasUnreadableElements = true
        // The receiver can become invalid even after its role was verified.
        if failure.reason == .stale { continue }
        verified?.childCountUnknown = true
      } catch is AXReadBudget.Exhausted {
        guard visits[0].evidence != nil else { throw Refusal.unavailable }
        result.hasUnreadableElements = true
        break
      }
      visits[slot].evidence = verified
    }
    try budget.checkDeadline()
    // Scheduling must not turn a focus change into a sibling reorder.
    var order = [0]
    index = 0
    var checking = positions
    while index < order.count {
      let slot = order[index]
      let visit = visits[slot]
      index += 1
      guard var evidence = visit.evidence else { continue }
      if index.isMultiple(of: 256) { try budget.checkDeadline() }
      var stable = true
      if let saved = visit.replay {
        do {
          try checkParent(evidence, budget: budget)
          try replay(saved, in: visit.node, budget: budget, children: visits[visit.children])
          try checkParent(evidence, budget: budget)
        } catch is AXReadBudget.RecoveryExhausted {
          recoveryLimit()
          stable = false
        } catch is AXReadBudget.Exhausted {
          result.hasUnreadableElements = true
          checking = false
          stable = false
        } catch let failure as BranchFailure {
          result.hasUnreadableElements = true
          if failure.reason == .stale {
            if slot == 0 { throw failure.reason }
            continue
          }
          stable = false
        }
        if !stable && saved.count > 0 { evidence.unreadableChildRanges = [0..<saved.count] }
      }
      if stable, checking, visit.wholeList, !visit.children.isEmpty,
        slot == 0 ? evidence.role == kAXWindowRole : visit.position != nil {
        do {
          // A recovered list has just replayed all its original ranges. Do
          // not retry it as ordinary paging outside its recovery allowance.
          let nodes = visits[visit.children].map(\.node)
          if visit.replay == nil {
            guard try verifiedSiblings(in: visit.node, budget: budget, expectedCount: nodes.count) == nodes
            else { throw BranchFailure(.stale) }
          }
          guard visit.children.allSatisfy({ visits[$0].originalIndex == $0 - visit.children.lowerBound })
          else { throw BranchFailure(.stale) }
          let group = AXPosition<Node>.Siblings(parent: evidence, path: visit.position, nodes: nodes)
          for child in visit.children {
            if child.isMultiple(of: 256) { try budget.checkDeadline() }
            if let index = visits[child].originalIndex {
              visits[child].position = AXPosition(siblings: group, index: index)
            }
          }
        } catch is BranchFailure {
          result.hasUnreadableElements = true
          for child in visit.children { visits[child].originalIndex = nil }
        } catch is AXReadBudget.Exhausted {
          result.hasUnreadableElements = true
          for child in visit.children { visits[child].originalIndex = nil }
          checking = false
        }
      }
      if visit.position == nil { evidence.originalIndex = visit.originalIndex }
      result.controls.append(make(evidence, visit.depth, visit.position))
      if stable { order.append(contentsOf: visit.children) }
    }
    if !TreeIdentity.reliable(order.compactMap { visits[$0].evidence }) { result.hasUnreadableElements = true }
    result.limits.sort()
    try budget.checkDeadline()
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
        return pid == owner.pid ? .success : .invalidUIElement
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
      },
      setTimeout: { AXUIElementSetMessagingTimeout($0, $1) })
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
