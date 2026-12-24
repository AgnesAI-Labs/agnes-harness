import AppKit

enum WindowDiscovery {
  struct Conflict: Error {}

  static func sample<T>(
    deadline: ContinuousClock.Instant, check: () throws -> Void, read: (Bool) throws -> T
  ) throws -> T {
    do { return try read(false) }
    catch is Conflict {
      try Task.checkCancellation()
      try check()
      guard .now + .milliseconds(350) < deadline else { throw Refusal.unavailable }
      do { return try read(true) }
      catch is Conflict { throw Refusal.unavailable }
    }
  }

  static func applicationWindows<Window>(
    deadline: ContinuousClock.Instant, check: () throws -> Void,
    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.075) },
    read: () throws -> (AXError, [Window]?)
  ) throws -> [Window] {
    func validate() throws {
      try Task.checkCancellation()
      try check()
      guard .now < deadline else { throw Refusal.unavailable }
    }
    // NSWorkspace can finish launching before the app answers AXWindows.
    // Retry only this read, on this instance. A missing value is not an empty list.
    for attempt in 0...2 {
      try validate()
      let result = try read()
      try validate()
      if result.0 == .cannotComplete && attempt < 2 && .now + .milliseconds(350) < deadline {
        pause()
        continue
      }
      guard let windows = try axValue(result) else { throw Refusal.unavailable }
      return windows
    }
    throw Refusal.unavailable
  }

  // Occlusion does not take a window off screen. Only report a positive
  // match when the AX window and the owner's normal layer are unambiguous.
  static func isOnScreen(
    pid: pid_t, bounds: CGRect, peers: [CGRect?], layers: [WindowLayer]?,
    hidden: Bool, minimized: Bool
  ) -> Bool {
    guard !hidden, !minimized, let layers, peers.filter({ $0 == bounds }).count == 1
    else { return false }
    let matches = layers.filter { $0.pid == pid && $0.layer == 0 && $0.bounds == bounds }
    return matches.count == 1 && matches[0].onScreen
  }

  // WindowServer can enumerate a parked window that AX does not expose.
  // Such a reference never enters the AX identity or input dictionaries.
  struct NoExposedWindow: Error {}

  static func row(_ token: String, app: String, title: String, bounds: CGRect,
    onScreen: Bool, currentSpace: Bool?) -> Object
  {
    ["windowId": token, "appName": app, "title": PixelControl.sensitive(title) ? "" : short(title),
     "bounds": methodBounds(bounds), "isOnScreen": onScreen,
     "onCurrentSpace": currentSpace as Any? ?? NSNull()]
  }

  // A normal layer omitted by AX vetoes complete enumeration, even when
  // parked at different bounds. Never use CG alone to select a window.
  static func inventoryMatches(_ layers: [WindowLayer]?, pid: pid_t, count: Int) -> Bool {
    guard let layers else { return false }
    return layers.filter { $0.pid == pid && $0.layer == 0 }.count <= count
  }

  // Use the unfiltered AXWindows array. A filtered-out sibling could be
  // a dialog, or could receive an app-level activation instead of the target.
  static func checkSelection<Window: Equatable>(
    _ selected: Window, in peers: [Window], activating: Bool,
    nonModalDocument: (Window) throws -> Bool
  ) throws {
    _ = try WindowSnapshot.membership(peers)
    guard !activating || peers.count == 1, peers.contains(selected),
      try peers.allSatisfy(nonModalDocument)
    else { throw Refusal.ambiguous }
  }

  static func read<Window>(
    instance: String, requested: String, deadline: ContinuousClock.Instant,
    check: () throws -> Void, invalidate: () -> Void,
    now: () -> ContinuousClock.Instant = { .now },
    pause: (Int) -> Void = { Thread.sleep(forTimeInterval: Double($0) / 1000) },
    windows: () throws -> [Window]
  ) throws -> [Window] {
    guard requested == instance else { throw Refusal.stale }
    func validate() throws {
      try Task.checkCancellation()
      try check()
      guard now() < deadline else { throw Refusal.unavailable }
    }
    do {
      // Only a successful empty enumeration permits another read. Leave room
      // for the AX messaging timeout, even when the request is short.
      for attempt in 0...6 {
        try validate()
        let found = try windows()
        try validate()
        if !found.isEmpty { return found }
        if attempt == 0 { invalidate() }
        guard attempt < 6, now() + .milliseconds(350) < deadline else { break }
        pause(100)
      }
      return []
    } catch {
      invalidate()
      throw error
    }
  }
}

// A publication replaces the entire enumeration. A partial enumeration may
// expose individual identities, but cannot establish an app membership wait.
struct WindowStore {
  let identities: [String: WindowIdentity]
  let minimized: Set<String>
  private(set) var published: [Object]
  private(set) var snapshot: WindowSnapshot?
  private(set) var catalog = [CGWindowID: String]()
  // Evidence only. Never index a retired identity by a writable target.
  var lastMinimized: WindowIdentity?

  init(
    identities: [String: WindowIdentity] = [:], minimized: Set<String> = [],
    published: [Object] = [], snapshot: WindowSnapshot? = nil
  ) {
    self.identities = identities
    self.minimized = minimized
    self.published = published
    self.snapshot = snapshot
  }

  var previous: [WindowIdentity] {
    var values = Array(identities.values)
    if let lastMinimized { values.append(lastMinimized) }
    return values
  }

  // Deduplication is for presentation only. A CG-only token can never
  // become an AX token, even when a title and frame happen to match.
  mutating func supplement(_ records: [(WindowLayer, String)], pid: pid_t, app: String,
    previous: WindowStore, stageManager: Bool = true,
    space: (CGWindowID) -> WindowSpace = { _ in WindowSpace(current: nil, orderedIn: nil) }) throws
  {
    var seen = Set<CGWindowID>()
    for (layer, name) in records where layer.pid == pid && layer.layer == 0 {
      guard layer.id != kCGNullWindowID, seen.insert(layer.id).inserted else {
        throw Refusal.ambiguous
      }
      // AppKit also parks anonymous backing surfaces during transitions.
      // Do not append them to an existing AX inventory as extra documents.
      if !identities.isEmpty && !layer.onScreen && name.isEmpty { continue }
      guard !layer.bounds.isEmpty, !identities.values.contains(where: {
        if let id = $0.screenID { return id == layer.id }
        return $0.rect == layer.bounds
      }) else { continue }
      guard published.count < 128 else { throw Refusal.unavailable }
      let token = previous.catalog[layer.id] ?? ref()
      catalog[layer.id] = token
      let status = space(layer.id)
      var row = WindowDiscovery.row(token, app: app, title: name, bounds: layer.bounds,
        onScreen: layer.onScreen, currentSpace: status.current)
      row["metadataOnly"] = true
      if layer.alpha == 1 && status.displayed(onScreen: layer.onScreen, stageManager: stageManager) {
        row["displayedOnSpace"] = true
      }
      published.append(row)
      if identities.isEmpty { snapshot = nil }
    }
  }

  func readable(_ target: String) throws -> WindowIdentity {
    if catalog.values.contains(target) { throw WindowDiscovery.NoExposedWindow() }
    guard let identity = identities[target], !minimized.contains(target) else { throw Refusal.stale }
    return identity
  }

  func token(
    for identity: WindowIdentity, minimized isMinimized: Bool, activity: WindowActivity?
  ) -> String {
    identities.first { target, prior in
      activity?.isStale(target) != true && minimized.contains(target) == isMinimized
        && prior.sameWindow(as: identity)
    }?.key ?? ref()
  }
}

extension Desktop {
  func listWindows(
    baseline: String, deadline: ContinuousClock.Instant, check: () throws -> Void
  ) throws -> [Object] {
    try access.windowActivity?.select(nil)
    if tracksObservations { try access.observeActivity(access.activity) }
    let root = AXUIElementCreateApplication(process.pid)
    func validate() throws {
      try check()
      _ = try process.validate()
      guard .now < deadline, desktopAvailable(), Permissions.probe().ready else {
        throw Refusal.unavailable
      }
    }
    do {
      return try WindowDiscovery.sample(deadline: deadline, check: validate) { retry in
        // The second sample gets one AX read, never another empty-list loop.
        let found: [AXUIElement]
        if retry {
          guard let rows = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
            !rows.isEmpty else { throw WindowDiscovery.Conflict() }
          found = rows
        } else {
          found = try WindowDiscovery.read(
            instance: instance, requested: instance, deadline: deadline,
            check: validate, invalidate: withdrawWindows
          ) {
            try root.applicationWindows(deadline: deadline, check: validate)
          }
        }
        return try enumerate(found, root: root, baseline: baseline, validate: validate)
      }
    } catch {
      if process.isCurrent { withdrawWindows() } else { invalidateWindows() }
      throw error
    }
  }

  private func enumerate(
    _ found: [AXUIElement], root: AXUIElement, baseline: String, validate: () throws -> Void
  ) throws -> [Object] {
    try validate()
    let previousStore = priorWindows ?? windowStore
    func publish(_ result: WindowStore) throws -> [Object] {
      var next = result
      if authorizedDesktop {
        // Losing CG metadata cannot take away an independently verified
        // AX window. An empty AX result, however, needs positive CG evidence.
        let inventory: [(WindowLayer, String)]
        if next.identities.isEmpty { inventory = try WindowLayer.catalog(pid: process.pid) }
        else { inventory = (try? WindowLayer.catalog(pid: process.pid)) ?? [] }
        let hidden = try process.validate().isHidden
        try next.supplement(inventory, pid: process.pid, app: label, previous: previousStore,
          stageManager: WindowSpace.stageManager || hidden, space: WindowSpace.read)
        // Never authorize a process-wide reopen from an AX omission.
        if next.published.isEmpty && (!found.isEmpty || inventory.contains(where: { $0.0.layer == 0 })) {
          throw WindowDiscovery.NoExposedWindow()
        }
      }
      try validate()
      publishWindows(next)
      return next.published
    }
    if found.isEmpty {
      let empty = WindowSnapshot(
        id: baseline, instance: instance, rows: [:], inventoryConsistent: authorizedDesktop)
      return try publish(WindowStore(snapshot: empty))
    }
    var states = [String: WindowSnapshot.Row]()
    var next = [String: WindowIdentity]()
    var rows = [Object]()
    var minimized = Set<String>()
    let membership = try WindowSnapshot.membership(found)
    let focused = root.element(kAXFocusedWindowAttribute)
    let app = try process.validate()
    let active = app.isActive
    let front = NSWorkspace.shared.frontmostApplication
    let hidden = app.isHidden
    let previous = previousStore.previous
    var candidates = [(Int, WindowIdentity, Bool)]()
    for (index, ax) in found.enumerated() {
      try validate()
      let w = WindowRef(owner: process, ax: ax)
      guard ax.belongs(to: process.pid), ax.read(kAXRoleAttribute) as? String == kAXWindowRole,
        !authorizedDesktop || ax.read(kAXModalAttribute) as? Bool == false,
        let isMinimized = w.ax.read(kAXMinimizedAttribute) as? Bool,
        !isMinimized || authorizedDesktop,
        let identity = try? WindowIdentity(w, previous: isMinimized || hidden ? previous : [])
      else { continue }
      do {
        try w.validate(minimized: isMinimized, knownStandard: identity.knownStandard)
      } catch Refusal.stale {
        continue
      }
      candidates.append((index, identity, isMinimized))
    }
    let peers = try found.map { peer -> CGRect? in
      try validate()
      return peer.belongs(to: process.pid) ? peer.bounds : nil
    }
    let layers = authorizedDesktop ? try? WindowLayer.discover(pid: process.pid, check: validate) : nil
    let inventory = authorizedDesktop ? layers : try? WindowLayer.inventory(pid: process.pid)
    for (index, candidate, isMinimized) in candidates {
      var identity = candidate
      let w = identity.window
      guard peers[index] == identity.rect, w.ax.read(kAXTitleAttribute) as? String == identity.title
      else { throw WindowDiscovery.Conflict() }
      let placement = WindowPlacement(
        hidden: hidden, minimized: isMinimized, pid: process.pid, bounds: identity.rect,
        index: index, peers: peers, layers: layers, singleDisplay: identity.pointerDisplay != nil)
      identity.placement = placement
      identity.layout = authorizedDesktop && !ownedSample
      let token = previousStore.token(for: identity, minimized: isMinimized, activity: access.windowActivity)
      if let prior = previousStore.identities[token] {
        identity.priorID = prior.screenID ?? prior.priorID
      }
      next[token] = identity
      if isMinimized { minimized.insert(token) }
      let state = authorizedDesktop ? placement.state : "available"
      var focus: WindowSnapshot.Focus?
      if let focused, focused.belongs(to: process.pid), found.contains(focused) {
        focus = .init(active: active, receiver: focused == w.ax)
      }
      states[token] = .init(
        identity: identity, state: .init(bounds: identity.rect, visibility: state), focus: focus)
      try demand(identity.rect.isFiniteRect)
      let onScreen = WindowDiscovery.isOnScreen(
        pid: process.pid, bounds: identity.rect, peers: peers, layers: inventory,
        hidden: hidden, minimized: isMinimized)
      let current = placement.id.map { WindowSpace.read($0).current ?? true }
      rows.append(WindowDiscovery.row(token, app: label, title: identity.title, bounds: identity.rect,
        onScreen: onScreen, currentSpace: current))
    }
    try validate()
    guard let final = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
      try WindowSnapshot.membership(final) == membership, app.isHidden == hidden
    else { throw WindowDiscovery.Conflict() }
    // Focus is a wait baseline, not a requirement for a window inventory.
    if active != app.isActive || front == nil || active != (app == front)
      || front != NSWorkspace.shared.frontmostApplication
      || focused != root.element(kAXFocusedWindowAttribute) {
      states = states.mapValues { .init(identity: $0.identity, state: $0.state, focus: nil) }
    }
    try validate()
    var snapshot: WindowSnapshot?
    if authorizedDesktop && states.count == found.count {
      let consistent = WindowDiscovery.inventoryMatches(layers, pid: process.pid, count: states.count)
      snapshot = WindowSnapshot(
        id: baseline, instance: instance, rows: states, inventoryConsistent: consistent)
    }
    guard authorizedDesktop || !rows.isEmpty else { throw Refusal.unavailable }
    return try publish(WindowStore(
      identities: next, minimized: minimized, published: rows, snapshot: snapshot))
  }
}

extension WindowIdentity {
  func checkPeers(_ root: AXUIElement, activating: Bool, matchingScreen: Bool = false) throws {
    let budget = AXReadBudget()
    guard let peers = try root.checkedRead(kAXWindowsAttribute, budget: budget) as? [AXUIElement]
    else { throw Refusal.unavailable }
    try WindowDiscovery.checkSelection(window.ax, in: peers, activating: activating) { peer in
      guard peer.belongs(to: window.owner.pid),
        try peer.checkedRead(kAXModalAttribute, budget: budget) as? Bool == false
      else { return false }
      // Selected subrole, including the known AppKit exception, was checked
      // by WindowRef.validate. Never extend the exception to an unknown peer.
      if CFEqual(peer, window.ax) { return true }
      if matchingScreen {
        guard let other = peer.bounds, other.isFiniteRect, !other.isEmpty, other != rect
        else { throw Refusal.ambiguous }
      }
      return try peer.checkedRead(kAXRoleAttribute, budget: budget) as? String == kAXWindowRole
        && peer.checkedRead(kAXSubroleAttribute, budget: budget) as? String
          == kAXStandardWindowSubrole
    }
    try budget.spend(0)
  }
}
