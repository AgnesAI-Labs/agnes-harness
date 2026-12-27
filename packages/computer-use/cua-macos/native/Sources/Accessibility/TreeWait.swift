import ApplicationServices
import Foundation

// Run on the serial AX worker. Notifications only wake the comparison. An
// unrelated window of the same process must never satisfy this condition.
private final class TreeWake {
  private let observer: AXObserver
  private let mode = CFRunLoopMode(rawValue: "ai.agnes.computer-use.tree-wait" as CFString)
  private let loop = CFRunLoopGetCurrent()!

  init?(_ pid: pid_t) {
    var observer: AXObserver?
    guard AXObserverCreate(pid, { _, _, _, _ in }, &observer) == .success, let observer else {
      return nil
    }
    self.observer = observer
    let app = AXUIElementCreateApplication(pid)
    guard AXUIElementSetMessagingTimeout(app, 0.1) == .success else { return nil }
    var active = false
    for name in [
      kAXValueChangedNotification, kAXLayoutChangedNotification,
      kAXSelectedRowsChangedNotification, kAXSelectedChildrenChangedNotification,
      kAXUIElementDestroyedNotification, kAXCreatedNotification,
    ] {
      if AXObserverAddNotification(observer, app, name as CFString, nil) == .success {
        active = true
      }
    }
    guard active else { return nil }
    CFRunLoopAddSource(loop, AXObserverGetRunLoopSource(observer), mode)
  }
  deinit {
    CFRunLoopRemoveSource(loop, AXObserverGetRunLoopSource(observer), mode)
  }
  func wait() {
    CFRunLoopRunInMode(mode, 0.04, true)
  }
}

// Counts are evidence against one observation. Unknown coverage on either
// side cannot establish membership changes or a reordering.
struct TreeDelta {
  // The wait response has its own limit, independent of the AX read budget.
  static let limit = 200
  var added = 0
  var removed = 0
  var updated = [String]()
  var reordered = false
  var partial = false
  var overflow = false
  var changed: Bool { overflow || added != 0 || removed != 0 || !updated.isEmpty || reordered }
  var row: Object {
    [
      "added": added, "removed": removed, "updated": updated, "reordered": reordered,
      "partial": partial,
    ]
  }

  // Retire before the first interruptible read. A timeout can retain the
  // comparison reference, never the right to dispatch through that reference.
  static func consume<Baseline>(
    _ target: String, active: inout [String: Baseline],
    comparisons: inout [String: Baseline], sample: (Baseline) throws -> Self
  ) throws -> Self {
    let previous = comparisons.removeValue(forKey: target)
    guard let baseline = active.removeValue(forKey: target) ?? previous else { throw Refusal.stale }
    let result = try sample(baseline)
    if !result.changed && !result.partial { comparisons[target] = baseline }
    return result
  }

  static func compare<Node: Hashable>(
    _ before: [Node], _ after: [Node], completeBefore: Bool, completeAfter: Bool,
    update: (Int, Int) throws -> String?
  ) rethrows -> Self {
    let old = TreePositions(before)
    let new = TreePositions(after)
    var result = Self(partial: !completeBefore || !completeAfter || old.ambiguous || new.ambiguous)
    var last = -1
    for (i, node) in before.enumerated() {
      guard old[node] != nil, let j = new[node] else {
        if !result.partial { result.removed += 1 }
        continue
      }
      if !result.partial && last > j { result.reordered = true }
      if let ref = try update(i, j) {
        if result.updated.count == limit { return Self(partial: true, overflow: true) }
        result.updated.append(ref)
      }
      last = j
    }
    if !result.partial { result.added = after.count - (before.count - result.removed) }
    if result.added > limit || result.removed > limit {
      return Self(partial: true, overflow: true)
    }
    return result
  }
}

// Change and stability waits must compare the same AX state. Handle identity,
// ancestry and window focus separately because a provider can recycle a node.
extension ElementState {
  func sameTreeState(as other: ElementState) -> Bool {
    control.depth == other.control.depth && control.role == other.control.role
      && scrollBars == other.scrollBars && catalog == other.catalog
      && enabled == other.enabled && frame == other.frame && label == other.label
      && pressed == other.pressed && text?.selection == other.text?.selection
      && value.map { Array($0.utf16) } == other.value.map { Array($0.utf16) }
  }
}

private struct TreeTimeout: Error {}

extension Observation {
  func treeDelta(completeBefore: Bool, timeout: Int, check: @escaping () throws -> Void) throws -> TreeDelta {
    guard !elements.isEmpty, (1...5000).contains(timeout), expires > .now else {
      throw Refusal.stale
    }
    let until = ContinuousClock.now + .milliseconds(timeout)
    let wake = TreeWake(window.window.owner.pid)
    let verify = {
      try check()
      guard expires > .now else { throw Refusal.stale }
      guard ContinuousClock.now < until else { throw TreeTimeout() }
    }
    // Keep only indices while comparing. Filtering out missing evidence must
    // not materialize a full duplicate of the retained ElementState table.
    let originals = elements.indices.filter { elements[$0].control.identity != nil }
    let before = originals.compactMap { elements[$0].control.identity }
    let budget = AXReadBudget.wait(limit: limit, deadline: min(until, expires), check: verify)
    var result = TreeDelta(partial: true)
    do {
      repeat {
        try verify()
        try window.check()
        let latest = try window.window.snapshotResult(depth: depth, limit: limit, readBudget: budget)
        try verify()
        let current = AXContext(window.window)
        let after = latest.controls.compactMap(\.identity)
        let controls = latest.controls.indices.filter { latest.controls[$0].identity != nil }
        let sample = try TreeIdentity.delta(
          before, after,
          complete: completeBefore && latest.complete && before.count == elements.count
            && after.count == latest.controls.count, reference: { elements[originals[$0]].id }
        ) { i, j in
          try verify()
          let old = elements[originals[i]]
          let new = ElementState(latest.controls[controls[j]])
          guard new.control.node.belongs(to: window.window.owner.pid),
            try new.control.node.subrole() != kAXSecureTextFieldSubrole
          else { throw Refusal.stale }
          if !old.sameTreeState(as: new)
            || (context.focus == old.control.node) != (current.focus == old.control.node)
          {
            return old.id
          }
          return nil
        }
        try window.check()
        try verify()
        result = sample
        if result.changed || .now + .milliseconds(40) >= until { break }
        if let wake { wake.wait() } else { Thread.sleep(forTimeInterval: 0.04) }
      } while .now < until
    } catch is TreeTimeout {
      // Discard a sample whose final permission/time check did not pass.
    }
    try check()
    return result
  }
}
