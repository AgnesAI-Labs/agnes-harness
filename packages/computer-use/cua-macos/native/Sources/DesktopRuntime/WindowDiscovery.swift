import AppKit
import MacPrivateAPI

enum WindowDiscovery {
  struct Conflict: Error {}

  // A wait observes this window's receiver status, not the identity of
  // whichever sibling is focused. Unknown endpoints never establish a baseline.
  static func stableFocus<Window: Equatable>(
    for target: Window, before: (active: Bool, receiver: Window)?,
    after: (active: Bool, receiver: Window)?
  ) -> WindowSnapshot.Focus? {
    guard let before, let after, before.active == after.active,
      (before.receiver == target) == (after.receiver == target) else { return nil }
    return .init(active: after.active, receiver: after.receiver == target)
  }

  static func sample<T>(
    deadline: ContinuousClock.Instant, check: () throws -> Void, invalidate: () -> Void,
    read: (Bool) throws -> T
  ) throws -> T {
    do { return try read(false) }
    catch is Conflict {
      // Even if a window moves back before the retry, the old frame and
      // point are stale. Keep only candidates for a fresh enumeration.
      invalidate()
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

  // A missing AX value can leave verified CG metadata, never proof of an
  // empty application. Revocation and replacement must escape this fallback.
  static func exposed<Window>(catalog: [WindowLayer.Record]?, check: () throws -> Void,
    read: () throws -> [Window]?) throws -> [Window]
  {
    do {
      guard let windows = try read(), !windows.isEmpty || catalog != nil else { throw Refusal.unavailable }
      return windows
    } catch Refusal.unavailable {
      try check()
      guard let catalog, !catalog.isEmpty else { throw Refusal.unavailable }
      return []
    }
  }

  // Occlusion does not take a window off screen. Only report a positive
  // match when the AX window and the owner's normal layer are unambiguous.
  static func isOnScreen(
    pid: pid_t, bounds: CGRect, peers: [CGRect?], layers: [WindowLayer]?,
    hidden: Bool, minimized: Bool, expected: CGWindowID? = nil
  ) -> Bool {
    guard !hidden, !minimized, let layers,
      peers.allSatisfy({ $0?.isFiniteRect == true && $0?.isEmpty == false }),
      peers.filter({ $0 == bounds }).count == 1
    else { return false }
    let matches = layers.filter { $0.pid == pid && $0.layer == 0 && $0.bounds == bounds }
    // Matching geometry cannot replace an existing AX number with a same-frame sibling.
    guard matches.count == 1, let match = matches.first, match.onScreen, match.id != kCGNullWindowID,
      expected == nil || expected == match.id else { return false }
    return layers.filter({ $0.id == match.id }).count == 1
  }

  // WindowServer can enumerate a parked window that AX does not expose.
  // Such a reference never enters the AX identity or input dictionaries.
  struct NoExposedWindow: Error {}

  // A presentation-only association (for example a same-frame twin) cannot
  // attest to ordering, size or the original window on another Space.
  static func displayed(
    _ association: WindowLayer.Association, id: CGWindowID, bounds: CGRect,
    space: WindowSpace, stageManager: Bool
  ) -> Bool {
    guard case .bound(let layer) = association, layer.id == id, layer.bounds == bounds,
      layer.layer == 0, layer.alpha == 1 else { return false }
    return space.displayed(onScreen: layer.onScreen, stageManager: stageManager)
  }

  static func row(_ token: String, app: String, title: String, bounds: CGRect,
    onScreen: Bool, currentSpace: Bool?) -> Object
  {
    ["windowId": token, "appName": app, "title": PixelControl.sensitive(title) ? "" : short(title),
     "bounds": methodBounds(bounds), "isOnScreen": onScreen,
     "onCurrentSpace": currentSpace as Any? ?? NSNull()]
  }

  // A normal layer omitted by AX vetoes complete enumeration, even when
  // parked at different bounds. Never use CG alone to select a window.
  static func inventoryMatches(_ layers: [WindowLayer]?, pid: pid_t, associated: Set<CGWindowID>) -> Bool {
    guard let layers else { return false }
    let ids = layers.filter { $0.pid == pid && $0.layer == 0 }.map(\.id)
    return ids.count == associated.count && !associated.contains(kCGNullWindowID) && Set(ids) == associated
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
  private var metadataRows = [CGWindowID: (token: String, layer: WindowLayer)]()
  var catalog: [CGWindowID: String] { metadataRows.mapValues { $0.token } }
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
    var values = identities.values.filter { !$0.window.readOnly }
    if let lastMinimized { values.append(lastMinimized) }
    return values
  }

  // CG metadata alone has no lifetime witness. A recycled number can have
  // identical attributes, so each publication needs fresh read-only tokens.
  mutating func supplement(_ records: [(WindowLayer, String)], pid: pid_t, app: String,
    associated: [CGWindowID: Object] = [:], stageManager: Bool = true, hidden: Bool = false,
    space: (CGWindowID) -> WindowSpace = { _ in WindowSpace(current: nil, orderedIn: nil) }) throws
  {
    let documents = Set(records.compactMap { layer, _ in
      layer.pid == pid && layer.layer == 0 ? layer.id : nil
    })
    guard documents.isSuperset(of: associated.keys) else { throw WindowDiscovery.Conflict() }
    let metadata = try WindowLayer.metadata(records, pid: pid, associated: Set(associated.keys), space: space)
    guard published.count + associated.count + metadata.count <= 128 else { throw Refusal.unavailable }
    // A mixed list may retain per-window state. windowBaseline rejects a
    // membership wait whenever the metadata catalog is nonempty.
    if identities.isEmpty && !metadata.isEmpty { snapshot = nil }
    var byID = associated
    for (layer, name, status) in metadata {
      let token = ref()
      metadataRows[layer.id] = (token, layer)
      var row = WindowDiscovery.row(token, app: app, title: name, bounds: layer.bounds,
        onScreen: !hidden && layer.onScreen, currentSpace: status.current)
      row["metadataOnly"] = true
      if !hidden && layer.layer == 0 && layer.alpha == 1
        && status.displayed(onScreen: layer.onScreen, stageManager: stageManager) {
        row["displayedOnSpace"] = true
      }
      byID[layer.id] = row
    }
    // Preserve WindowServer order, then append independent AX-only rows.
    published = records.compactMap { $0.0.pid == pid ? byID[$0.0.id] : nil } + published
  }

  // A read-only app show can use a still-live document even if an unrelated
  // panel vanished. Prefer a local document over one displayed on another Space.
  func displayedDocument(_ records: [WindowLayer.Record], pid: pid_t,
    space: (CGWindowID) -> WindowSpace) -> CGWindowID? {
    var remote: CGWindowID?
    for (layer, title) in records {
      guard layer.pid == pid, layer.layer == 0, layer.alpha == 1,
        let prior = metadataRows[layer.id]?.layer, prior.pid == pid,
        prior.layer == layer.layer, prior.bounds == layer.bounds, prior.alpha == layer.alpha,
        !PixelControl.sensitive(title) else { continue }
      let status = space(layer.id)
      if layer.onScreen && status.current == true { return layer.id }
      if remote == nil, !layer.onScreen, status.current == false, status.orderedIn == true {
        remote = layer.id
      }
    }
    return remote
  }

  // Compare adjacent samples of the validated process only. Matching CG
  // records justify a fresh metadata read, never a durable identity or AX access.
  func refreshedMetadata(_ token: String, after prior: WindowStore) throws -> String {
    guard let old = prior.metadataRows.values.first(where: { $0.token == token }),
      let fresh = metadataRows[old.layer.id], fresh.layer == old.layer,
      fresh.token != token, identities[fresh.token] == nil
    else { throw Refusal.stale }
    return fresh.token
  }

  func readable(_ target: String) throws -> WindowIdentity {
    if catalog.values.contains(target) { throw WindowDiscovery.NoExposedWindow() }
    guard let identity = identities[target], !minimized.contains(target) else { throw Refusal.stale }
    return identity
  }

  func metadataLayer(for token: String) -> WindowLayer? {
    metadataRows.values.first { $0.token == token }?.layer
  }

  var metadataTargets: [(token: String, layer: WindowLayer)] {
    metadataRows.values.map { ($0.token, $0.layer) }
  }

  // Public window ids are the WindowServer numbers when one is verified.
  // Internal tokens remain the lookup keys for identities and metadata rows.
  func publicID(for token: String) -> CGWindowID? {
    if let metadata = metadataRows.values.first(where: { $0.token == token }) {
      return metadata.layer.id
    }
    guard let identity = identities[token] else { return nil }
    return identity.screenID ?? identity.catalogID ?? identity.window.binding.number
  }

  func internalID(for text: String) -> String? {
    if identities[text] != nil || metadataRows.values.contains(where: { $0.token == text }) {
      return text
    }
    guard let id = CGWindowID(text), id > 0, String(id) == text else { return nil }
    if let match = metadataRows.values.first(where: { $0.layer.id == id }) { return match.token }
    if let match = identities.first(where: {
      $0.value.screenID == id || $0.value.catalogID == id || $0.value.window.binding.number == id
    }) { return match.key }
    return nil
  }

  func isMetadataTarget(_ text: String) -> Bool {
    if catalog.values.contains(text) { return true }
    guard let id = CGWindowID(text), id > 0, String(id) == text else { return false }
    return metadataRows[id] != nil
  }

  func internalID(_ id: CGWindowID) -> String? {
    if let match = metadataRows.values.first(where: { $0.layer.id == id }) { return match.token }
    return identities.first(where: {
      $0.value.screenID == id || $0.value.catalogID == id || $0.value.window.binding.number == id
    })?.key
  }

  func token(
    for identity: WindowIdentity, minimized isMinimized: Bool, activity: WindowActivity?
  ) -> String {
    identities.first { target, prior in
      activity?.isStale(target) != true && minimized.contains(target) == isMinimized
        && prior.canRelist(as: identity) && prior.window.readScope == identity.window.readScope
    }?.key ?? ref()
  }
}

extension Desktop {
  // Present public WindowServer numbers and names while retaining internal
  // metadata/scope markers for the Host's authority checks.
  func publicWindowRows(_ rows: [Object]) -> [Object] {
    let inventory = try? WindowLayer.catalog(pid: process.pid)
    let names = Dictionary(inventory?.map { ($0.0.id, $0.1) } ?? [], uniquingKeysWith: { a, _ in a })
    return rows.map { row in
      var result = row
      guard let token = row["windowId"] as? String, let id = windowStore.publicID(for: token) else {
        return result
      }
      result["windowId"] = String(id)
      if let name = names[id] { result["title"] = name }
      return result
    }
  }

  // Window-server rows in public form. Internal scope markers remain present
  // for the Host's window tracking and are removed at the model boundary.
  func observedWindowRows(target: String? = nil) -> [Object] {
    let info = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [Object] ?? []
    let metadataTokens = Set(windowStore.catalog.values)
    var displayedTokens = Set<String>()
    for row in windowStore.published {
      if row["displayedOnSpace"] as? Bool == true, let token = row["windowId"] as? String {
        displayedTokens.insert(token)
      }
    }
    var rows = [Object]()
    for raw in info {
      guard let pid = (raw[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid == process.pid,
        let id = (raw[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
        let layer = (raw[kCGWindowLayer as String] as? NSNumber)?.intValue
      else { continue }
      let boundsRaw = raw[kCGWindowBounds as String] as? NSDictionary
      let rect = boundsRaw.flatMap { CGRect(dictionaryRepresentation: $0) } ?? .zero
      let onScreen = (raw[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
      let space = WindowSpace.read(id)
      let discoverable = layer == 0
        || (onScreen && space.current != false && rect.width > 0 && rect.height > 0)
      if !discoverable, target != String(id) { continue }
      var row: Object = [
        "windowId": String(id),
        "appName": raw[kCGWindowOwnerName as String] as? String ?? "",
        "title": raw[kCGWindowName as String] as? String ?? "",
        "bounds": [
          "x": Double(rect.origin.x), "y": Double(rect.origin.y),
          "width": Double(rect.width), "height": Double(rect.height),
        ],
        "isOnScreen": onScreen,
        "onCurrentSpace": space.current.map { $0 as Any } ?? NSNull(),
      ]
      let token = windowStore.internalID(id)
      if let token, metadataTokens.contains(token) {
        row["metadataOnly"] = true
        if displayedTokens.contains(token) { row["displayedOnSpace"] = true }
      } else if token == nil {
        row["metadataOnly"] = true
      }
      rows.append(row)
    }
    return rows
  }

  func publicListWindows(
    baseline: String, deadline: ContinuousClock.Instant,
    check: () throws -> Void
  ) throws -> [Object] {
    _ = try listWindows(baseline: baseline, deadline: deadline, check: check)
    return observedWindowRows()
  }

  func listWindows(
    baseline: String, deadline: ContinuousClock.Instant,
    check: () throws -> Void
  ) throws -> [Object] {
    try access.windowActivity?.select(nil)
    if tracksObservations { try access.observeActivity(access.activity) }
    let root = AXUIElementCreateApplication(process.pid)
    func validate() throws {
      try Task.checkCancellation()
      try check()
      _ = try process.validate()
      guard .now < deadline, desktopAvailable(), Permissions.accessibilityGranted else {
        throw Refusal.unavailable
      }
    }
    do {
      return try WindowDiscovery.sample(
        deadline: deadline, check: validate, invalidate: withdrawWindows
      ) { retry in
        try validate()
        let catalog = authorizedDesktop ? try? WindowLayer.catalog(pid: process.pid) : nil
        try validate()
        // The second sample gets one AX read, never another empty-list loop.
        let found: [AXUIElement] = try WindowDiscovery.exposed(catalog: catalog, check: validate) {
          if retry { return try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement] }
          if let catalog, !catalog.isEmpty {
            return try root.applicationWindows(deadline: deadline, check: validate)
          }
          var initial = true
          return try WindowDiscovery.read(
            instance: instance, requested: instance, deadline: deadline,
            check: validate, invalidate: withdrawWindows
          ) {
            if initial {
              initial = false
              return try root.applicationWindows(deadline: deadline, check: validate)
            }
            guard let list = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement]
            else { throw Refusal.unavailable }
            return list
          }
        }
        return try enumerate(found, catalog: catalog, root: root, baseline: baseline,
          deadline: deadline, validate: validate)
      }
    } catch {
      if process.isCurrent { withdrawWindows() } else { invalidateWindows() }
      throw error
    }
  }

  private func enumerate(
    _ listed: [AXUIElement], catalog: [WindowLayer.Record]?, root: AXUIElement,
    baseline: String, deadline: ContinuousClock.Instant,
    validate: () throws -> Void
  ) throws -> [Object] {
    try validate()
    let budget = AXReadBudget(deadline: deadline)
    func documents(_ windows: [AXUIElement]) throws -> [AXUIElement] {
      guard authorizedDesktop && !ownedSample else { return windows }
      return try root.rootSources(windows: windows, budget: budget).documents {
        try validate()
        return try $0.ownedRole(pid: process.pid, budget: budget)
      }
    }
    // A DSH-style window listing is primarily WindowServer metadata. If
    // Accessibility is busy or incomplete, continue with the verified CG
    // catalog as metadata-only rows instead of failing the whole read.
    let found: [AXUIElement]
    if listed.isEmpty {
      found = []
    } else {
      do {
        found = try documents(listed)
      } catch Refusal.unavailable {
        guard let catalog, !catalog.isEmpty else { throw Refusal.unavailable }
        found = []
      }
    }
    let previousStore = priorWindows ?? windowStore
    var associated = [CGWindowID: Object]()
    func publish(_ result: WindowStore) throws -> [Object] {
      var next = result
      if authorizedDesktop {
        try validate()
        let inventory: [WindowLayer.Record]
        if let catalog {
          inventory = try WindowLayer.catalog(pid: process.pid)
          guard WindowLayer.unchanged(catalog, inventory) else { throw WindowDiscovery.Conflict() }
        } else {
          // A missing inventory cannot prove that the application has no windows.
          guard !next.identities.isEmpty else { throw Refusal.unavailable }
          inventory = []
        }
        let hidden = try process.validate().isHidden
        try next.supplement(inventory, pid: process.pid, app: label, associated: associated,
          stageManager: WindowSpace.stageManager, hidden: hidden, space: WindowSpace.read)
        // Never authorize a process-wide reopen from an AX omission.
        if next.published.isEmpty && (!found.isEmpty || !inventory.isEmpty) {
          throw WindowDiscovery.NoExposedWindow()
        }
      }
      try validate()
      publishWindows(next)
      return next.published
    }
    if found.isEmpty {
      if catalog?.isEmpty == true {
        guard let final = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
          try documents(final).isEmpty else { throw WindowDiscovery.Conflict() }
      }
      let empty = WindowSnapshot(
        id: baseline, instance: instance, rows: [:], inventoryConsistent: authorizedDesktop)
      return try publish(WindowStore(snapshot: empty))
    }
    var next = [String: WindowIdentity]()
    var rows = [Object]()
    var minimized = Set<String>()
    let membership = try WindowSnapshot.membership(found)
    let app = try process.validate()
    func focusSample() -> (active: Bool, receiver: AXUIElement)? {
      let active = app.isActive
      guard let front = NSWorkspace.shared.frontmostApplication, active == (app == front),
        let focused = root.element(kAXFocusedWindowAttribute),
        focused.belongs(to: process.pid), found.contains(focused) else { return nil }
      return (active, focused)
    }
    let initialFocus = authorizedDesktop ? focusSample() : nil
    let hidden = app.isHidden
    let previous = previousStore.previous
    let refs = try found.map { ax -> WindowRef? in
      try validate()
      guard ax.belongs(to: process.pid), ax.read(kAXRoleAttribute) as? String == kAXWindowRole
      else { return nil }
      return WindowRef(owner: process, ax: ax, accepted: nativeAcceptance)
    }
    let peers = try refs.map { peer -> CGRect? in
      try validate()
      return peer?.ax.bounds
    }
    let associations = try WindowLayer.associations(catalog, pid: process.pid, peers: peers,
      numbers: refs.map { $0?.binding.number })
    try validate()
    let layers = authorizedDesktop ? try? WindowLayer.current(includingOffscreenFor: process.pid) : nil
    let inventory = authorizedDesktop ? catalog?.map { $0.0 } : try? WindowLayer.inventory(pid: process.pid)
    var bound = Set<CGWindowID>()
    for (index, ref) in refs.enumerated() {
      try validate()
      guard var w = ref else { continue }
      let record: WindowLayer?
      let catalogID: CGWindowID?
      switch associations[index] {
      case .metadataOnly: continue
      case .axOnly:
        catalogID = nil
        record = nil
      case .presentation(let id):
        catalogID = id
        record = nil
      case .bound(let layer):
        catalogID = layer.id
        record = layer
      }
      guard !authorizedDesktop || w.ax.read(kAXModalAttribute) as? Bool == false,
        let isMinimized = w.ax.read(kAXMinimizedAttribute) as? Bool,
        !isMinimized || authorizedDesktop
      else { continue }
      let identityBefore = isMinimized || hidden ? previous : []
      guard var identity = try? WindowIdentity(w, catalogID: catalogID, previous: identityBefore)
      else { continue }
      do {
        guard listed.contains(w.ax) else { throw Refusal.stale }
        try w.validate(minimized: isMinimized, knownStandard: identity.knownStandard)
      } catch Refusal.stale {
        try validate()
        guard authorizedDesktop, !ownedSample, !isMinimized else { continue }
        // An omitted document or a document under a sheet can be inspected
        // only with independent, current read evidence. Never reuse its token
        // if AXWindows membership or the modal chain subsequently changes.
        do {
          let scope = try w.validateTreeRoot(includeMenus: false, budget: budget)
          guard scope.readOnly, scope.listed == listed.contains(w.ax) else { continue }
          w.readScope = scope
          identity = try WindowIdentity(w, catalogID: catalogID)
        } catch Refusal.stale { continue }
      }
      guard peers[index] == identity.rect else { throw WindowDiscovery.Conflict() }
      if let record { bound.insert(record.id) }
      let placement = WindowPlacement(
        hidden: hidden, minimized: isMinimized, pid: process.pid, bounds: identity.rect,
        index: index, peers: peers, layers: record == nil ? nil : layers,
        singleDisplay: identity.pointerDisplay != nil)
      if let id = placement.id, id != record?.id { throw WindowDiscovery.Conflict() }
      identity.placement = placement
      identity.layout = authorizedDesktop && !ownedSample && !w.readOnly
      let token = previousStore.token(for: identity, minimized: isMinimized, activity: access.windowActivity)
      if let prior = previousStore.identities[token] {
        identity.priorID = prior.screenID ?? prior.priorID
      }
      next[token] = identity
      if isMinimized { minimized.insert(token) }
      try demand(identity.rect.isFiniteRect)
      let onScreen = record.map { !hidden && !isMinimized && $0.onScreen } ?? WindowDiscovery.isOnScreen(
        pid: process.pid, bounds: identity.rect, peers: peers, layers: inventory,
        hidden: hidden, minimized: isMinimized, expected: w.binding.number ?? catalogID)
      let space = record.map { WindowSpace.read($0.id) }
      var row = WindowDiscovery.row(token, app: label, title: identity.title, bounds: identity.rect,
        onScreen: onScreen, currentSpace: space?.current)
      if !hidden, !isMinimized, let record, let space,
        WindowDiscovery.displayed(associations[index], id: record.id, bounds: identity.rect,
          space: space, stageManager: WindowSpace.stageManager) {
        row["displayedOnSpace"] = true
      }
      if let id = identity.catalogID {
        guard associated.updateValue(row, forKey: id) == nil else { throw WindowDiscovery.Conflict() }
      } else {
        rows.append(row)
      }
    }
    try validate()
    guard let final = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
      Set(final) == Set(listed), try WindowSnapshot.membership(documents(final)) == membership,
      app.isHidden == hidden
    else { throw WindowDiscovery.Conflict() }
    for (index, peer) in refs.enumerated() {
      try validate()
      guard let w = peer else { continue }
      guard w.ax.belongs(to: process.pid), w.numberIsCurrent,
        w.ax.read(kAXRoleAttribute) as? String == kAXWindowRole,
        w.ax.bounds == peers[index] else { throw WindowDiscovery.Conflict() }
    }
    for (token, identity) in next {
      try validate()
      if let scope = identity.window.readScope,
        try identity.window.validateTreeRoot(includeMenus: false, budget: budget) != scope {
        throw WindowDiscovery.Conflict()
      }
      let ax = identity.window.ax
      guard !authorizedDesktop || ax.read(kAXModalAttribute) as? Bool == false,
        ax.read(kAXMinimizedAttribute) as? Bool == minimized.contains(token),
        ax.read(kAXTitleAttribute) as? String == identity.title else { throw WindowDiscovery.Conflict() }
    }
    try validate()
    var snapshot: WindowSnapshot?
    if authorizedDesktop && next.count == found.count && !next.values.contains(where: { $0.window.readOnly }),
      WindowDiscovery.inventoryMatches(inventory, pid: process.pid, associated: bound) {
      let finalFocus = initialFocus == nil ? nil : focusSample()
      let states = next.mapValues { identity in
        WindowSnapshot.Row(identity: identity,
          state: .init(bounds: identity.rect, visibility: identity.placement?.state ?? "unknown"),
          focus: WindowDiscovery.stableFocus(for: identity.window.ax, before: initialFocus, after: finalFocus))
      }
      snapshot = WindowSnapshot(
        id: baseline, instance: instance, rows: states, inventoryConsistent: true)
    }
    guard authorizedDesktop || !rows.isEmpty else { throw Refusal.unavailable }
    return try publish(WindowStore(
      identities: next, minimized: minimized, published: rows, snapshot: snapshot))
  }
}

extension WindowIdentity {
  // A parked document has no screen placement. Verify it in place without
  // manufacturing a screen ID or enabling any of the screen/input routes.
  func verifyOtherSpace() throws -> WindowOperation {
    guard let id = catalogID, !PixelControl.sensitive(title) else { throw Refusal.stale }
    try check()
    let owner = window.owner
    guard try !owner.validate().isHidden else { throw Refusal.stale }
    let root = AXUIElementCreateApplication(owner.pid)
    try checkPeers(root, activating: window.binding.number == nil, matchingScreen: true)
    let records = try WindowLayer.catalog(pid: owner.pid)
    let association = try WindowLayer.associations(records, pid: owner.pid,
      peers: [rect], numbers: [window.binding.number])[0]
    let space = WindowSpace.read(id)
    guard space.current == false,
      WindowDiscovery.displayed(association, id: id, bounds: rect, space: space,
        stageManager: WindowSpace.stageManager)
    else { throw Refusal.unavailable }
    return .satisfied
  }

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
