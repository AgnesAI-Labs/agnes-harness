import AppKit

extension TreeIdentity {
  // Offsets are zero-based in the original AX parent. Ranges are half-open.
  // None of these fields supplies an element reference or write authority.
  func describeCoverage(in row: inout Object) {
    if let originalIndex { row["originalIndex"] = originalIndex }
    if childCountUnknown { row["childCountUnknown"] = true }
    if !unreadableChildRanges.isEmpty {
      row["unreadableChildRanges"] = unreadableChildRanges.map { [$0.lowerBound, $0.upperBound] }
    }
  }
}

// Owned by one observation on the serial desktop worker. Keep indices and page
// boundaries, not a second copy of the tree or the serialized tool responses.
final class StatePages {
  // Scoped to the signed work request, never to the snapshot. A continuation
  // can have a different allowance, and direct reads only pay the wire cost.
  @TaskLocal static var textByteLimit: Int?

  struct Size {
    let wire: Int
    let text: Int

    init(_ object: Any) throws {
      let data = try JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
      wire = data.count
      // The plugin encodes the StateResult as a JSON string. The serialized
      // value already contains no raw controls. Escape quotes and backslashes
      // once more, and account for the plugin's literal \u003c in place of <.
      var count = data.count + 2
      for byte in data {
        if byte == 34 || byte == 92 { count += 1 }
        if byte == 60 { count += 6 }
      }
      text = count
    }

    func fits(wireLimit: Int, textLimit: Int?) -> Bool {
      wire <= wireLimit && text <= (textLimit ?? Int.max)
    }
  }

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
  private var hasSummary = false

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

  // Even an empty observation must pass the final delivery checks. A cursor
  // can end without every row having been delivered in full.
  var finished: Bool { !pages.isEmpty && through == order.count && pending == nil }
  var complete: Bool { finished && !hasSummary && limits.isEmpty && !unreadable }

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
      item = row.filter {
        ["role", "elementId", "depth", "enabled", "originalIndex", "unreadableChildRanges", "childCountUnknown"]
          .contains($0.key)
      }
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

  // Price rows incrementally against both envelopes, including the actual
  // cursor on non-final pages. Only the final, checked projection grants IDs.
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
    let partial = try Size(response("", start: start, next: continuation, summarized: false))
    let last = try Size(response("", start: start, next: nil, summarized: summarized))
    let textLimit = Self.textByteLimit
    var lines = [String]()
    var wireUsed = 0
    var textUsed = 0
    for offset in start..<end {
      try check()
      let item = try row(order[offset])
      let overhead = offset + 1 == order.count ? last : partial
      let text = try line(item, at: offset, start: start, summarized: summarized)
      let cost = try Size([text])
      // [""] costs 4 bytes on the wire and 8 as a quoted string.
      // Each row separator costs 2 bytes on the wire and 3 in the tool text.
      wireUsed += cost.wire - 4 + (lines.isEmpty ? 0 : 2)
      textUsed += cost.text - 8 + (lines.isEmpty ? 0 : 3)
      if !overhead.fits(wireLimit: byteLimit - wireUsed, textLimit: textLimit.map { $0 - textUsed }) {
        guard saved == nil else { throw Refusal.unavailable }
        if !lines.isEmpty { break }
        lines.append(try line(item, at: offset, start: start, summarized: true))
        summarized = true
        break
      }
      lines.append(text)
      if summarized { break }
    }
    let stop = start + lines.count
    let next = stop < order.count ? continuation : nil
    let result = response(lines.joined(separator: "\n"), start: start, next: next, summarized: summarized)
    guard try Size(result).fits(wireLimit: byteLimit, textLimit: textLimit) else { throw Refusal.unavailable }
    try check()
    if let saved {
      guard saved.range == start..<stop, saved.next == next else { throw Refusal.stale }
    } else {
      pages[key] = Page(range: start..<stop, next: next, summarized: summarized)
      if summarized { hasSummary = true }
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
  func checkPageVersion(_ pages: StatePages, budget: AXReadBudget,
    check: @escaping () throws -> Void) throws
  {
    try check()
    guard try window.documentStamp() == pages.document else { throw Refusal.stale }
    let latest = try window.window.snapshotResult(
      depth: depth, limit: limit, readBudget: budget)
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
