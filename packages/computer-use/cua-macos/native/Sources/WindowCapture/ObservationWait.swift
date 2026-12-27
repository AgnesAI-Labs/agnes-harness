import AppKit

// Only a digest of the authorized, masked PNG is retained for comparison.
// Comparison requires the same window, output dimensions and exact mask.
struct PixelBaseline {
  let observation: String
  let window: CGWindowID
  let bounds: CGRect
  let width, height: Int
  let regions: [CGRect]
  let digest: String

  init(observation: String, frame: Frame) throws {
    let extent = CGRect(x: 0, y: 0, width: frame.width, height: frame.height)
    guard !frame.png.isEmpty, !frame.regions.isEmpty, frame.window != kCGNullWindowID,
      frame.bounds.isFiniteRect, !frame.bounds.isEmpty,
      (8...1456).contains(frame.width), (8...1456).contains(frame.height),
      frame.regions.allSatisfy({ $0.isFiniteRect && !$0.isEmpty && extent.contains($0) })
    else { throw Refusal.unavailable }
    self.observation = observation
    window = frame.window
    bounds = frame.bounds
    width = frame.width
    height = frame.height
    regions = frame.regions
    digest = sha(frame.png)
  }

  func compare(_ frame: Frame) throws -> String {
    guard frame.window == window, frame.bounds == bounds, frame.regions == regions,
      frame.width == width, frame.height == height, !frame.png.isEmpty
    else { throw Refusal.stale }
    return sha(frame.png)
  }
}

private struct TreeSample: Equatable {
  let elements: SnapshotRows<ElementState>
  let focus: AXUIElement
  let receiver: AXUIElement

  init(_ elements: SnapshotRows<ElementState>, _ context: AXContext, pid: pid_t) throws {
    guard !elements.isEmpty, let focus = context.focus, let receiver = context.window,
      focus.belongs(to: pid), receiver.belongs(to: pid)
    else { throw Refusal.unavailable }
    self.elements = elements
    self.focus = focus
    self.receiver = receiver
  }

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.focus == rhs.focus && lhs.receiver == rhs.receiver
      && lhs.elements.elementsEqual(rhs.elements) { a, b in
        a.control.node == b.control.node && a.control.identity == b.control.identity
          && a.sameTreeState(as: b)
      }
  }
}

extension WindowWait {
  // Admit the wait before consuming the observation so a pending cursor
  // remains usable. Only a change wait can use a partial comparison.
  func treeBaselineComplete(pages: StatePages?, nativeComplete: Bool) throws -> Bool {
    guard let pages, pages.finished else { throw Refusal.stale }
    let complete = nativeComplete && pages.complete
    guard condition != .stable || complete else { throw Refusal.stale }
    return complete
  }
}

extension Desktop {
  func waitForObservation(
    _ request: WindowWait, grant: Int, epoch: Int, lease: String, check: @escaping () throws -> Void
  ) throws -> Object {
    let target = request.binding
    let activity = WindowWait.activityGuard(access, lease: lease, epoch: epoch)
    let validate = {
      try Task.checkCancellation()
      try check()
      try activity()
    }
    switch request.condition {
    case .windows, .state, .focus:
      let snapshot = try windowBaseline(for: request)
      return try snapshot.wait(request, desktop: self, validate: validate)
    case .stable, .pixels, .tree: break
    }
    let identity = try windowStore.readable(target)
    guard let baseline = evidence.baseline(target),
      baseline.id == request.after, baseline.target == target,
      baseline.revision["controlEpoch"] == epoch, baseline.revision["grantRevision"] == grant,
      identity.window.ax == baseline.window.window.ax
    else { throw Refusal.stale }
    let readsPixels = request.condition == .pixels || request.source == .pixels
    let live = {
      try validate()
      guard .now < baseline.expires, desktopAvailable(),
        readsPixels ? Permissions.probe().ready : Permissions.accessibilityGranted
      else { throw Refusal.stale }
    }
    if request.condition == .tree {
      guard baseline.visual == nil else { throw Refusal.stale }
      let complete = try request.treeBaselineComplete(pages: baseline.pages, nativeComplete: baseline.complete)
      let delta = try evidence.consumeTree(target) { observation in
        try live()
        try identity.check()
        return try observation.treeDelta(completeBefore: complete, timeout: request.timeout, check: live)
      }
      return [
        "matched": delta.changed, "changed": delta.changed,
        "timedOut": !delta.changed, "delta": delta.row,
      ]
    }
    guard authorizedDesktop, !ownedSample else { throw Refusal.forbidden }
    if request.source == .tree {
      _ = try request.treeBaselineComplete(pages: baseline.pages, nativeComplete: baseline.complete)
    }
    // A transient change can invalidate permission to act even if the value
    // later returns to the original. Only comparison evidence may survive.
    retireObservation(target)
    try live()
    if request.source == .tree {
      let initial = try TreeSample(baseline.elements, baseline.context, pid: process.pid)
      return try request.run(baseline: initial, check: live) { validate in
        try identity.check()
        let context = AXContext(identity.window)
        let tree = try identity.window.snapshotResult(
          depth: baseline.depth, limit: baseline.limit, check: validate)
        guard tree.complete else { throw Refusal.unavailable }
        let nodes = try SnapshotRows(tree.controls, limit: baseline.limit) { node in
          try validate()
          guard node.node.belongs(to: process.pid),
            try node.node.subrole() != kAXSecureTextFieldSubrole
          else { throw Refusal.forbidden }
          return ElementState(node)
        }
        try identity.check()
        try context.check(identity.window)
        return try TreeSample(nodes, context, pid: process.pid)
      }
    }
    let pixels = try evidence.pixelBaseline(for: baseline)
    guard identity.screenID == pixels.window, pixels.bounds == identity.rect
    else { throw Refusal.stale }
    return try request.run(baseline: pixels.digest, check: live) { validate in
      try identity.check()
      let (frame, _) = try screenshotFrame(identity, nodes: [], kind: .wait, check: validate)
      try validate()
      return try pixels.compare(frame)
    }
  }
}
