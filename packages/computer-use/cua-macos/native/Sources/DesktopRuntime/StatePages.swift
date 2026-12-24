import AppKit

// Owned by one observation on the serial desktop worker. Keep indices and page
// boundaries, not a second copy of the tree or the serialized tool responses.
final class StatePages {
  private struct Page {
    let range: Range<Int>
    let next: String?
    let summarized: Bool
  }

  let lease: String
  let options: StateOptions
  let document: String?
  private let base: Object
  private let limits: [String]
  private let unreadable: Bool
  private let order: [Int]
  private var pages = [String: Page]()
  private var pending: String?
  private var through = 0

  init(lease: String, app: String, window: String, snapshot: String, windows: [Object],
    options: StateOptions, order: [Int], limits: [String], unreadable: Bool, document: String? = nil)
  {
    self.lease = lease
    self.options = options
    self.document = document
    self.order = order
    self.limits = limits
    self.unreadable = unreadable
    base = [
      "appHandle": app, "windowId": window, "snapshotId": snapshot, "windows": windows,
      "hasUnreadableElements": unreadable,
    ]
  }

  var finished: Bool { through == order.count && pending == nil }

  func delivered(_ index: Int) -> Bool {
    order.prefix(through).contains(index)
  }

  func accepts(_ cursor: String) -> Bool {
    !cursor.isEmpty && (pending == cursor || pages[cursor] != nil)
  }

  func checkCoverage(count: Int, limits: [String], unreadable: Bool) throws {
    guard order.count == count, self.limits == limits, self.unreadable == unreadable
    else { throw Refusal.stale }
  }

  private func response(_ tree: String, start: Int, next: String?, summarized: Bool) -> Object {
    var result = base
    result["tree"] = tree
    result["truncated"] = start > 0 || next != nil || summarized || !limits.isEmpty || unreadable
    result["nextCursor"] = next
    return result
  }

  private func line(_ row: Object, at offset: Int, start: Int, summarized: Bool) throws -> String {
    var item = row
    if summarized {
      item = row.filter { ["role", "elementId", "depth", "enabled"].contains($0.key) }
      item["label"] = ""
      item["summarized"] = true
    }
    item["position"] = order[offset]
    if offset == start {
      // Trusted fields are separate from application-controlled labels.
      item["coverage"] = [
        "maxElements": options.limit, "maxDepth": options.depth,
        "offset": start, "observed": order.count, "limits": limits, "unreadable": unreadable,
      ] as Object
    }
    let data = try JSONSerialization.data(withJSONObject: item, options: [.sortedKeys, .withoutEscapingSlashes])
    return String(decoding: data, as: UTF8.self)
  }

  private func bytes(_ object: Any) throws -> Int {
    try JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]).count
  }

  // Count the escaped representation of each line inside the outer JSON string.
  // Account for both possible envelopes, including the actual cursor on non-final pages.
  func read(cursor: String?, byteLimit: Int, check: () throws -> Void,
    row: (Int) throws -> Object) throws -> Object
  {
    try check()
    let key = cursor ?? ""
    let saved = pages[key]
    if let cursor {
      guard accepts(cursor) else { throw Refusal.stale }
    } else if saved != nil { throw Refusal.stale }
    let start = saved?.range.lowerBound ?? through
    let end = saved?.range.upperBound ?? order.count
    let continuation = saved?.next ?? ref()
    var summarized = saved?.summarized ?? false
    let partial = try bytes(response("", start: start, next: continuation, summarized: false))
    let last = try bytes(response("", start: start, next: nil, summarized: summarized))
    var lines = [String]()
    var used = 0
    for offset in start..<end {
      try check()
      let item = try row(order[offset])
      let overhead = offset + 1 == order.count ? last : partial
      var text = try line(item, at: offset, start: start, summarized: summarized)
      // ["..."] has four bytes of framing. A line separator encodes as \n.
      let separator = lines.isEmpty ? 0 : 2
      var cost = try bytes([text]) - 4 + separator
      if overhead + used + cost > byteLimit {
        guard saved == nil else { throw Refusal.unavailable }
        if !lines.isEmpty { break }
        text = try line(item, at: offset, start: start, summarized: true)
        cost = try bytes([text]) - 4
        // The summary also changes the final envelope's truncated flag.
        // Check the exact encoded result below, before advancing the cursor.
        summarized = true
      }
      used += cost
      lines.append(text)
      if summarized { break }
    }
    let stop = start + lines.count
    let next = stop < order.count ? continuation : nil
    let result = response(lines.joined(separator: "\n"), start: start, next: next, summarized: summarized)
    guard try bytes(result) <= byteLimit else { throw Refusal.unavailable }
    try check()
    if let saved {
      guard saved.range == start..<stop, saved.next == next else { throw Refusal.stale }
    } else {
      pages[key] = Page(range: start..<stop, next: next, summarized: summarized)
      through = stop
      pending = next
    }
    return result
  }
}

extension WindowIdentity {
  func documentStamp() throws -> String? {
    guard let raw = try window.ax.checkedRead(kAXDocumentAttribute) else { return nil }
    guard let value = raw as? String else { throw Refusal.stale }
    return sha(Data(value.utf8))
  }
}

extension Observation {
  // Presentation order never changes the original element index or the wait baseline.
  func pageOrder(check: () throws -> Void) throws -> [Int] {
    var parents = [AXUIElement: Int]()
    var order = [Int]()
    var emitted = Set<Int>()
    order.reserveCapacity(elements.count)
    func include(_ index: Int) {
      var path = [Int]()
      var current = index
      while emitted.insert(current).inserted {
        path.append(current)
        guard let parent = elements[current].control.identity?.parent,
          let next = parents[parent], next < current else { break }
        current = next
      }
      order.append(contentsOf: path.reversed())
    }
    for (index, element) in elements.enumerated() {
      if index.isMultiple(of: 256) { try check() }
      let node = element.control.node
      guard parents.updateValue(index, forKey: node) == nil else { throw Refusal.stale }
      if index == 0 || node == context.focus { include(index) }
    }
    for (index, element) in elements.enumerated() {
      if index.isMultiple(of: 256) { try check() }
      if element.enabled && (element.pressed || element.text != nil || element.catalog.command != nil
        || element.catalog.setting != nil) { include(index) }
    }
    order.append(contentsOf: elements.indices.filter { !emitted.contains($0) })
    try check()
    return order
  }

  // A later page can project the original snapshot only. Re-enumeration checks
  // structure and identity. It must never replace the original element handles.
  func checkPageVersion(_ pages: StatePages, deadline: ContinuousClock.Instant,
    check: @escaping () throws -> Void) throws
  {
    try check()
    guard try window.documentStamp() == pages.document else { throw Refusal.stale }
    let latest = try window.window.snapshotResult(
      depth: depth, limit: limit, deadline: min(expires, deadline), check: check)
    try pages.checkCoverage(count: latest.controls.count, limits: latest.limits,
      unreadable: latest.hasUnreadableElements)
    for (index, control) in latest.controls.enumerated() {
      if index.isMultiple(of: 256) { try check() }
      let before = elements[index].control
      guard let identity = before.identity, identity == control.identity, before.depth == control.depth
      else { throw Refusal.stale }
    }
    let now = AXContext(window.window)
    guard now.window == context.window, now.focus == context.focus,
      try window.documentStamp() == pages.document else { throw Refusal.stale }
  }
}
