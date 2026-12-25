import AppKit

// Values never leave the worker. The wire result contains neither the
// sampled content nor a fresh writable observation.
struct WindowWait {
  enum Condition: String {
    case windows, state, focus, pixels, tree, stable
  }
  let condition: Condition
  enum Source: String { case tree, pixels }
  let source: Source?
  let quiet: Int?
  let timeout: Int
  let after: String
  let binding: String

  init(_ params: Object) throws {
    guard Method.wait.accepts(params),
      let condition = Condition(rawValue: params["condition"] as? String ?? "tree")
    else { throw Refusal.forbidden }
    self.condition = condition
    binding = try params.string(condition == .windows ? "appHandle" : "windowId")
    after = try params.string("after")
    timeout = try params.number("timeoutMs")
    if condition == .stable {
      let ms = try params.number("quietMs")
      guard let source = Source(rawValue: try params.string("source")), ms <= timeout
      else { throw Refusal.forbidden }
      self.source = source
      quiet = ms
    } else {
      source = nil
      quiet = nil
    }
  }

  // Report USER_BUSY via the existing IPC error. The observation is
  // read-only, but a new action may not silently inherit control after input.
  static func activityGuard(_ fence: SessionFence, lease: String, epoch: Int) -> () throws -> Void {
    let start = fence.activity
    return {
      try fence.check(lease, epoch)
      if fence.activity != start {
        fence.takeover()
        throw UserBusy()
      }
    }
  }

  private struct Timeout: Error {}

  func run<Value: Equatable>(
    baseline: Value, check: @escaping () throws -> Void,
    now: @escaping () -> ContinuousClock.Instant = { .now },
    pause: (Int) -> Void = { Thread.sleep(forTimeInterval: Double($0) / 1000) },
    sample: (@escaping () throws -> Void) throws -> Value
  ) throws -> Object {
    let deadline = now() + .milliseconds(timeout)
    let validate = {
      try Task.checkCancellation()
      try check()
      guard now() < deadline else { throw Timeout() }
    }
    var remainingFrames = 2
    let pixel = source == .pixels || condition == .pixels
    var last: (value: Value, since: ContinuousClock.Instant)?
    do {
      while true {
        try validate()
        if pixel && remainingFrames == 0 {
          pause(20)
          continue
        }
        if pixel { remainingFrames -= 1 }
        let value = try sample(validate)
        try validate()
        let instant = now()
        let changed = value != baseline
        let matched: Bool
        if let quiet {
          if let last, value == last.value {
            matched = instant >= last.since + .milliseconds(quiet)
          } else {
            last = (value, instant)
            matched = false
          }
        } else {
          matched = changed
        }
        if matched {
          try validate()
          return ["matched": true, "changed": changed, "timedOut": false]
        }
        let interval = pixel ? (quiet ?? max(1, timeout / 2)) : min(quiet ?? 40, 40)
        let remaining = instant.duration(to: deadline).components
        let ms = Int(remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000)
        if ms <= 0 { throw Timeout() }
        var delay = min(ms, interval)
        while delay > 0 {
          try validate()
          pause(min(delay, 40))
          delay -= min(delay, 40)
        }
      }
    } catch is Timeout {
      try Task.checkCancellation()
      try check()
      return ["matched": false, "changed": false, "timedOut": true]
    }
  }
}

struct WindowSnapshot {
  struct State: Equatable {
    let bounds: CGRect
    let visibility: String

    // Unknown is not a transition. Keep polling the same AX identity until
    // positive evidence returns, even if the initial Space was unavailable.
    func sample(_ placement: WindowPlacement, bounds: CGRect, expected: CGWindowID?) throws -> Self {
      if let expected, let id = placement.id, id != expected { throw Refusal.stale }
      guard placement.state != "unknown" else { return self }
      return Self(bounds: bounds, visibility: placement.state)
    }
  }
  struct Focus: Equatable {
    let active: Bool
    let receiver: Bool
  }
  struct Row {
    let identity: WindowIdentity
    let state: State
    let focus: Focus?
  }
  let id: String
  let instance: String
  let rows: [String: Row]
  let expires: ContinuousClock.Instant
  let inventoryConsistent: Bool

  init(id: String, instance: String, rows: [String: Row],
       inventoryConsistent: Bool,
       expires: ContinuousClock.Instant = .now + .seconds(15)) {
    self.id = id
    self.instance = instance
    self.rows = rows
    self.inventoryConsistent = inventoryConsistent
    self.expires = expires
  }

  static func membership<Element: Equatable>(_ windows: [Element]) throws -> Membership<Element> {
    guard windows.count <= 128,
      windows.indices.allSatisfy({ !windows.prefix($0).contains(windows[$0]) })
    else { throw Refusal.ambiguous }
    return Membership(items: windows)
  }

  // A temporary AX omission can coincide with parking a window. A surviving
  // CG number or matching frame vetoes disappearance, never selects a peer.
  static func checkRemoval(_ layers: [WindowLayer], pid: pid_t, id: CGWindowID?, bounds: CGRect) throws {
    guard !layers.contains(where: {
      $0.pid == pid && $0.layer == 0 && ($0.id == id || $0.bounds == bounds)
    }) else { throw Refusal.ambiguous }
  }

  struct Membership<Element: Equatable>: Equatable {
    let items: [Element]
    static func == (lhs: Self, rhs: Self) -> Bool {
      lhs.items.count == rhs.items.count && lhs.items.allSatisfy(rhs.items.contains)
    }
  }

  // A closed window is a valid membership change, but cannot satisfy a
  // focus or state wait. Never reselect a peer by its title or coordinates.
  func wait(
    _ request: WindowWait, desktop: Desktop, validate: @escaping () throws -> Void
  ) throws -> Object {
    guard desktop.authorizedDesktop, desktop.instance == instance, request.after == id
    else { throw Refusal.stale }
    let owner = desktop.process
    let root = AXUIElementCreateApplication(owner.pid)
    let check = { [expires] in
      try validate()
      guard .now < expires, desktopAvailable(), Permissions.accessibilityGranted else {
        throw Refusal.stale
      }
      _ = try owner.validate()
    }
    func peers(_ validate: () throws -> Void) throws -> [AXUIElement] {
      guard let list = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
        list.count <= 128 else { throw Refusal.unavailable }
      for peer in list {
        try validate()
        guard peer.belongs(to: owner.pid), peer.read(kAXRoleAttribute) as? String == kAXWindowRole
        else { throw Refusal.stale }
      }
      return list
    }
    // A sampled change can make a prior screen binding invalid even if the
    // window moves back before the next command.
    defer { desktop.withdrawWindows() }
    try check()
    if request.condition == .windows {
      guard request.binding == instance else { throw Refusal.stale }
      return try request.run(
        baseline: Self.membership(rows.values.map { $0.identity.window.ax }), check: check
      ) { validate in
        let list = try peers(validate)
        let remaining = try Self.membership(list)
        let removed = rows.values.filter { !list.contains($0.identity.window.ax) }
        if !removed.isEmpty {
          let layers = try WindowLayer.current(includingOffscreenFor: owner.pid)
          for row in removed {
            try Self.checkRemoval(layers, pid: owner.pid,
              id: row.identity.screenID ?? row.identity.priorID, bounds: row.identity.rect)
          }
        }
        return remaining
      }
    }
    guard let row = rows[request.binding] else { throw Refusal.stale }
    let window = row.identity.window
    func locate(_ list: [AXUIElement]) throws -> Int {
      guard let index = list.firstIndex(of: window.ax), list.lastIndex(of: window.ax) == index,
        window.ax.read(kAXTitleAttribute) as? String == row.identity.title
      else { throw Refusal.stale }
      guard let minimized = try window.ax.checkedRead(kAXMinimizedAttribute) as? Bool else {
        throw Refusal.unavailable
      }
      try window.validate(minimized: minimized, knownStandard: true)
      try row.identity.checkPeers(root, activating: false)
      return index
    }
    switch request.condition {
    case .state:
      return try request.run(baseline: row.state, check: check) { validate in
        let list = try peers(validate)
        let index = try locate(list)
        let rects = try list.map { peer in
          try validate()
          return peer.bounds
        }
        guard let bounds = rects[index],
          let minimized = try window.ax.checkedRead(kAXMinimizedAttribute) as? Bool
        else { throw Refusal.unavailable }
        let hidden = try owner.validate().isHidden
        let layers = hidden || minimized ? nil : try? WindowLayer.current(includingOffscreenFor: owner.pid)
        let display = PointerDisplay(bounds)
        let placement = WindowPlacement(
          hidden: hidden, minimized: minimized, pid: owner.pid,
          bounds: bounds, index: index, peers: rects, layers: layers,
          singleDisplay: display != nil
            && (row.identity.pointerDisplay == nil || row.identity.pointerDisplay == display))
        try validate()
        guard window.ax.bounds == bounds, try owner.validate().isHidden == hidden,
          try window.ax.checkedRead(kAXMinimizedAttribute) as? Bool == minimized,
          try Self.membership(peers(validate)) == Self.membership(list)
        else { throw Refusal.stale }
        return try row.state.sample(placement, bounds: bounds,
          expected: row.identity.screenID ?? row.identity.priorID)
      }
    case .focus:
      guard let before = row.focus else { throw Refusal.unavailable }
      return try request.run(baseline: before, check: check) { validate in
        let list = try peers(validate)
        _ = try locate(list)
        let app = try owner.validate()
        guard let front = NSWorkspace.shared.frontmostApplication, app.isActive == (front == app),
          let receiver = root.element(kAXFocusedWindowAttribute), list.contains(receiver),
          try Self.membership(peers(validate)) == Self.membership(list),
          root.same(kAXFocusedWindowAttribute, receiver), front == NSWorkspace.shared.frontmostApplication
        else { throw Refusal.unavailable }
        return Focus(active: app.isActive, receiver: receiver == window.ax)
      }
    default: throw Refusal.forbidden
    }
  }
}

extension Desktop {
  // A capture can establish the state of its window, never full app membership.
  func capturedWindow(_ observation: Observation) -> WindowSnapshot? {
    guard authorizedDesktop, !ownedSample, let app = try? process.validate() else { return nil }
    let identity = observation.window
    let rect = identity.rect
    var visibility = "unknown"
    if app.isHidden {
      visibility = "hidden"
    } else if identity.screenID != nil {
      var current = identity
      let root = AXUIElementCreateApplication(process.pid)
      if (try? identity.checkPeers(root, activating: false, matchingScreen: true)) != nil,
        (try? current.locate(after: identity)) == true, let placement = current.placement {
        visibility = placement.state
      }
    }
    var focus: WindowSnapshot.Focus?
    if let receiver = observation.context.window, receiver.belongs(to: process.pid) {
      focus = .init(active: app.isActive, receiver: receiver == identity.window.ax)
    }
    let row = WindowSnapshot.Row(identity: identity,
      state: .init(bounds: rect, visibility: visibility), focus: focus)
    return WindowSnapshot(id: observation.id, instance: instance, rows: [observation.target: row],
      inventoryConsistent: false, expires: observation.expires)
  }

  func windowBaseline(for request: WindowWait) throws -> WindowSnapshot {
    if let snapshot = windowSnapshot, snapshot.id == request.after,
      request.condition == .windows ? windowStore.catalog.isEmpty : snapshot.rows[request.binding] != nil {
      return snapshot
    }
    guard request.condition != .windows,
      let observation = evidence.baseline(request.binding), observation.id == request.after,
      let snapshot = observation.windowBaseline
    else { throw Refusal.stale }
    return snapshot
  }
}
