import AppKit
import MacPrivateAPI

struct ShowContext<Front: Equatable, Receiver: Equatable> {
  var front: Front

  mutating func acceptReopenFront(_ current: Front, target: Front) throws {
    guard receiver == nil, current == target else { throw Refusal.stale }
    front = current
  }
  let receiver: Receiver?
  let spaces: [String: UInt64]

  // Only app-scoped show uses this choice. An observed receiver that no
  // longer has a unique binding must never silently select its sibling.
  func target(in candidates: [String: Receiver]) throws -> String {
    let matches = candidates.filter { receiver == nil || receiver == $0.value }
    guard matches.count == 1, let key = matches.keys.first else { throw Refusal.ambiguous }
    return key
  }

  func target(in candidates: [String: Receiver], reviewed: String?) throws -> String {
    if candidates.count > 1 {
      guard let reviewed, let receiver, candidates[reviewed] == receiver else { throw Refusal.ambiguous }
    } else if reviewed != nil { throw Refusal.stale }
    return try target(in: candidates)
  }

  // A background recovery may expose its first local receiver. Keep that
  // exact object across the entire animation, including gaps in CG reads.
  func observe(_ current: Self, sent: Bool, selected: Receiver?, pinned: inout Receiver?) throws {
    var expected = pinned
    if sent, expected == nil, let first = current.receiver {
      guard selected == nil || selected == first else { throw Refusal.stale }
      expected = first
    }
    try check(current, restored: expected)
    guard current.receiver == expected else { throw Refusal.stale }
    pinned = expected
  }

  func check(_ current: Self, restored: Receiver? = nil) throws {
    guard !spaces.isEmpty, !spaces.values.contains(0) else { throw Refusal.unavailable }
    // A reopened app can acquire its first local receiver. Never follow a
    // different receiver, foreground application or display transition.
    guard front == current.front, spaces == current.spaces,
      receiver == current.receiver || (receiver == nil && current.receiver == restored)
    else { throw Refusal.stale }
  }
}

extension WindowStore {
  func showTarget(_ show: ShowContext<NSRunningApplication, AXUIElement>, reviewed: String?) throws -> String {
    guard catalog.isEmpty, identities.values.allSatisfy({ !$0.window.readOnly })
    else { throw WindowDiscovery.NoExposedWindow() }
    return try show.target(in: identities.mapValues { $0.window.ax }, reviewed: reviewed)
  }

  func explicitTarget(_ id: String) throws -> String {
    if catalog.values.contains(id) { throw WindowDiscovery.NoExposedWindow() }
    guard identities[id] != nil else { throw Refusal.stale }
    return id
  }

  // Only app-scoped show can report a freshly observed metadata row.
  // No explicit token survives a CG-only refresh.
  func displayedForShow() throws -> String {
    guard identities.isEmpty, catalog.count == 1, let token = catalog.values.first,
      published.count == 1, let row = published.first,
      row["windowId"] as? String == token, row["metadataOnly"] as? Bool == true,
      row["displayedOnSpace"] as? Bool == true else { throw WindowDiscovery.NoExposedWindow() }
    return token
  }

  func displayedForShow(after prior: WindowStore) throws -> String {
    let old = try prior.displayedForShow()
    let current = try displayedForShow()
    guard try refreshedMetadata(old, after: prior) == current else { throw Refusal.stale }
    return current
  }

  func metadataShow(_ target: String) throws -> Object {
    guard try displayedForShow() == target else { throw Refusal.stale }
    return ["windowId": target, "dispatched": false, "foregroundChanged": false]
  }
}

extension Desktop {
  func showContext(awaitingFirstWindow: Bool = false,
    checkFront: (NSRunningApplication, NSRunningApplication, [String: UInt64]) throws -> Void = { _, _, _ in }
  ) throws -> ShowContext<NSRunningApplication, AXUIElement> {
    guard authorizedDesktop, !ownedSample, desktopAvailable(), Permissions.accessibilityGranted
    else { throw Refusal.forbidden }
    guard !WindowSpace.stageManager else { throw Refusal.unavailable }
    let app = try process.validate()
    guard let front = NSWorkspace.shared.frontmostApplication else { throw Refusal.unavailable }
    let spaces = try WindowSpace.currentDisplays()
    try checkFront(front, app, spaces)
    let active = app.isActive
    guard active == (front == app) else {
      if awaitingFirstWindow { throw AXReadPending() }
      throw Refusal.unavailable
    }
    let root = AXUIElementCreateApplication(process.pid)
    let value = try root.checkedRead(kAXFocusedWindowAttribute, allowPending: awaitingFirstWindow)
    if awaitingFirstWindow && active && value == nil { throw AXReadPending() }
    guard value.map({ CFGetTypeID($0) == AXUIElementGetTypeID() }) ?? !active
    else { throw Refusal.unavailable }
    let receiver = value.map { $0 as! AXUIElement }
    guard receiver?.belongs(to: process.pid) != false else { throw Refusal.stale }
    return ShowContext(front: front, receiver: receiver, spaces: spaces)
  }

  // Reuse the signed multi-window membership and focused receiver checks.
  func activationTarget(deadline: ContinuousClock.Instant) throws -> String {
    let sample = try showSample(showContext())
    try checkShowMembers(sample, deadline: deadline)
    return try sample.verify(showSample(showContext()), events: access.windowActivity)
  }

  private func resolveWindowTarget(
    _ call: MethodCall, show: ShowContext<NSRunningApplication, AXUIElement>?,
    review: NativeShowSample?, deadline: ContinuousClock.Instant, check: () throws -> Void
  ) throws -> String {
    // A stale explicit target must never fall back to another document or reopen.
    if let id = call.params["windowId"] as? String {
      return try windowStore.explicitTarget(id)
    }
    guard authorizedDesktop, !ownedSample, call.kind == .show || call.kind == .activate
    else { throw Refusal.forbidden }
    if call.kind == .activate {
      // Resolve under the current lease, never from a prior model observation.
      _ = try listWindows(baseline: call.toolUseId, deadline: deadline, check: check)
      guard windowStore.catalog.isEmpty, !windows.isEmpty else { throw WindowDiscovery.NoExposedWindow() }
      if windows.count == 1, let only = windows.keys.first { return only }
      return try activationTarget(deadline: deadline)
    }
    if call.allowReopen {
      guard review == nil, show?.receiver == nil, windows.isEmpty, windowStore.catalog.isEmpty,
        let snapshot = windowSnapshot, snapshot.rows.isEmpty, snapshot.instance == instance,
        snapshot.id == call.toolUseId, snapshot.inventoryConsistent, snapshot.expires > .now
      else { throw Refusal.stale }
      // Only the signed, separately reviewed empty-app request can prompt.
      // Resolution and dispatch revalidate permission without prompting.
      try check()
      try access.requireControl()
      _ = try WindowRecovery.prepare(process, selected: nil, requestPermission: true)
      try check()
      return instance
    }
    if let review, let show {
      // Verify the original publication before refreshing. A new enumeration
      // must neither extend this review nor silently replace the original ID.
      let cached = try showSample(show)
      guard cached.expires == review.expires else { throw Refusal.stale }
      let target = try review.verify(cached, events: access.windowActivity)
      _ = try listWindows(baseline: call.toolUseId, deadline: deadline, check: check)
      let fresh = try showSample(showContext())
      guard try review.verify(fresh, events: access.windowActivity) == target else { throw Refusal.stale }
      return target
    }
    // getApp selects a process. Its initial empty cache says nothing about
    // whether a window exists. Resolve the app-scoped request in this lease.
    if windows.isEmpty && !windowStore.catalog.isEmpty {
      let prior = windowStore
      _ = try listWindows(baseline: ref(), deadline: deadline, check: check)
      return try windowStore.displayedForShow(after: prior)
    }
    if windows.isEmpty && windowStore.catalog.isEmpty && windowSnapshot == nil {
      _ = try listWindows(baseline: call.toolUseId, deadline: deadline, check: check)
    }
    if let show, !windows.isEmpty {
      return try windowStore.showTarget(show, reviewed: nil)
    }
    if !windowStore.catalog.isEmpty {
      return try windowStore.displayedForShow()
    }
    throw Refusal.ambiguous
  }

  func operateWindow(
    _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
    admission: WindowAdmission?, showReview: NativeShowSample?, named: NamedLayout? = nil,
    check: () throws -> Void
  ) throws -> Object {
    guard (call.kind == .performAction) == (named != nil) else { throw Refusal.forbidden }
    let p = call.params
    let layout = named?.layout ?? WindowLayout(rawValue: call.kind.rawValue)
    let initialActivity = call.kind == .show ? access.activity : nil
    if let initialActivity {
      try access.check(lease, call.epoch)
      try access.checkInput(initialActivity)
    }
    let initial = call.kind == .show ? try ShowPreflightStale.inspect(call) { try showContext() } : nil
    let target: String
    if let named {
      target = try windowStore.explicitTarget(named.target)
      guard let current = windows[target], named.identity.sameWindow(as: current),
        named.identity.screenID == current.screenID, named.identity.rect == current.rect,
        named.identity.title == current.title else { throw Refusal.stale }
    } else {
      target = try ShowPreflightStale.inspect(call) {
        try resolveWindowTarget(call, show: initial, review: showReview, deadline: deadline, check: check)
      }
    }
    let expectedID = initial == nil ? nil : windows[target]?.catalogID
    let selected = initial == nil ? nil : windows[target]?.window.ax
    var baseline = initial
    var receiver = initial?.receiver
    func checkShow(_ attempt: WindowAttempt? = nil) throws {
      guard var initial = baseline else { return }
      if let showReview, attempt?.dispatched != true || attempt?.feedback != nil {
        try checkShowMembers(showReview, deadline: deadline)
      }
      // During an approved reopen the process may become active before AX
      // publishes its first receiver. Never accept a gap after it is pinned.
      let opening = call.reopenFocus && target == instance && attempt?.dispatched == true
      let waiting = opening && receiver == nil && attempt?.feedback == nil
      let current = try showContext(awaitingFirstWindow: waiting) { front, app, spaces in
        guard spaces == initial.spaces else { throw Refusal.stale }
        if opening, initial.front != front {
          try initial.acceptReopenFront(front, target: app)
          baseline = initial
          attempt?.focusChanged = true
        }
      }
      try initial.observe(current, sent: attempt?.dispatched == true, selected: selected, pinned: &receiver)
      if let showReview {
        guard try showReview.verify(showSample(current), events: access.windowActivity) == target
        else { throw Refusal.stale }
      }
      if let rebound = attempt?.feedback {
        guard let id = rebound.screenID, expectedID == nil || expectedID == id,
          WindowSpace.read(id).displayed(onScreen: true, stageManager: WindowSpace.stageManager)
        else { throw Refusal.unconfirmed }
        try initial.check(current, restored: rebound.window.ax)
      }
      if let initialActivity, attempt != nil {
        try access.checkDispatch(lease, epoch: call.epoch, action: call.operation, activity: initialActivity)
      }
      try Task.checkCancellation()
      guard .now < deadline else { throw Refusal.stale }
    }
    if let initialActivity, windowStore.catalog.values.contains(target) {
      try checkShow()
      try check()
      try access.check(lease, call.epoch)
      try access.checkInput(initialActivity)
      return try windowStore.metadataShow(target)
    }
    try ShowPreflightStale.inspect(call) {
      try access.windowActivity?.select(target == instance ? nil : target)
    }
    try access.requireControl()
    let argument = try named == nil ? layout?.argument(p) : named?.argument
    if let layout {
      guard let identity = windows[target], let display = identity.pointerDisplay
      else { throw Refusal.stale }
      _ = try layout.destination(argument, from: identity.rect, display: display.bounds)
    }
    let effect = layout?.rawValue ?? call.kind.rawValue
    func resolve() throws -> WindowOperation {
      if let initial, p["windowId"] == nil, target != instance {
        guard try windowStore.showTarget(initial, reviewed: showReview == nil ? nil : target) == target
        else { throw Refusal.stale }
        if showReview == nil, let selected = windows[target] {
          try selected.checkPeers(AXUIElementCreateApplication(process.pid), activating: true)
        }
      }
      if call.kind == .show, let identity = windows[target],
        !minimizedTargets.contains(target), identity.placement?.state == "unknown" {
        return try identity.verifyOtherSpace()
      }
      return try windowOperation(effect, target: target, deadline: deadline)
    }
    let mechanism = try ShowPreflightStale.inspect(call, resolve)
    if named != nil {
      try demand(try access.held.inputs(target: target).isEmpty)
    } else if mechanism != .satisfied || call.kind != .show {
      guard access.held.releaseAll() else { throw Refusal.cleanupFailed }
    }
    let plan = WindowCommand(
      lease: lease, operation: call.operation, action: effect,
      target: target, epoch: call.epoch, mechanism: mechanism, deadline: deadline,
      argument: argument, reopenFocus: call.reopenFocus)
    let activity = named?.activity ?? initialActivity ?? access.activity
    try admission?.admit(plan, access: access, activity: activity)
    let attempt = try plan.run(access: access, activity: activity, resolve: {
      try check()
      let resolved = try resolve()
      try checkShow()
      return resolved
    }) { attempt in
      try performWindowAction(plan, actionID: call.operation, activity: activity, attempt: attempt,
        named: named, checkShow: { try checkShow($0) })
      if initial != nil, attempt.feedback == nil { throw Refusal.unconfirmed }
    }
    let sent = attempt.dispatched == true
    if let verified = attempt.feedback {
      VisualCoordinator.shared.slot(access, lease: lease, epoch: call.epoch, actionID: call.operation)?
        .follow(verified, revision: 1, activity: activity)
    }
    var result: Object = ["dispatched": sent]
    if named != nil { return result }
    if call.kind == .show {
      result["windowId"] = target == instance ? NSNull() as Any : target
      result["foregroundChanged"] = attempt.focusChanged == true
    } else if let layout {
      result["windowId"] = target
      result["onCurrentSpace"] = (attempt.onCurrentSpace as Any?) ?? NSNull()
      result["focusChanged"] = attempt.focusChanged
      if layout != .close && layout != .minimize {
        guard let rect = attempt.bounds else { throw Refusal.unconfirmed }
        result["bounds"] = methodBounds(rect)
      }
    } else {
      result["foregroundChanged"] = sent && mechanism == .activate
    }
    return result
  }
}

private struct ForegroundObservation {
  let frontPid: pid_t?
  let focusedWindowID: CGWindowID?
  let frontWindowID: CGWindowID?
  let frontWindowPid: pid_t?

  var json: Object {
    [
      "frontPid": frontPid.map { NSNumber(value: $0) } ?? NSNull(),
      "focusedWindowId": focusedWindowID.map { String($0) } ?? NSNull(),
      "frontWindowId": frontWindowID.map { String($0) } ?? NSNull(),
      "frontWindowPid": frontWindowPid.map { NSNumber(value: $0) } ?? NSNull(),
    ]
  }

  func frontWindow(of pid: pid_t) -> Any {
    guard frontWindowPid == pid, let id = frontWindowID else { return NSNull() }
    return String(id)
  }

  static func change(before: ForegroundObservation, after: ForegroundObservation) -> Any {
    if let a = before.frontPid, let b = after.frontPid, a != b { return true }
    if let a = before.frontWindowID, let b = after.frontWindowID, a != b { return true }
    guard before.frontPid != nil, after.frontPid != nil,
      before.frontWindowID != nil, after.frontWindowID != nil else { return NSNull() }
    return false
  }
}

extension Desktop {
  private func topOnScreenWindow() -> (pid: pid_t?, id: CGWindowID?)? {
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Object] ?? []
    for row in rows {
      guard let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0 else { continue }
      let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
      let id = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value
      guard let id else { return nil }
      return (pid, id)
    }
    return nil
  }

  private func foregroundObservation(pid: pid_t) -> ForegroundObservation {
    let server = WindowServerAPI()
    let app = AXUIElementCreateApplication(pid)
    let focusedRaw = app.read(kAXFocusedWindowAttribute)
    let focusedID: CGWindowID? = {
      guard let focusedRaw, CFGetTypeID(focusedRaw) == AXUIElementGetTypeID() else { return nil }
      return server.windowID(focusedRaw as! AXUIElement, accepted: nativeAcceptance)
    }()
    let top = topOnScreenWindow()
    return ForegroundObservation(
      frontPid: NSWorkspace.shared.frontmostApplication?.processIdentifier,
      focusedWindowID: focusedID, frontWindowID: top?.id, frontWindowPid: top?.pid)
  }

  // Application activation reports the foreground before and after the
  // request, including a no-op when the application is already frontmost.
  func activateApplication(
    _ call: MethodCall, deadline: ContinuousClock.Instant, check: @escaping () throws -> Void
  ) throws -> Object {
    guard call.params["windowId"] == nil else { throw Refusal.forbidden }
    try access.requireControl()
    try check()
    let pid = process.pid
    let before = foregroundObservation(pid: pid)
    let activationRequested = before.frontPid != pid
    if activationRequested {
      try Task.checkCancellation()
      try check()
      guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
        throw Refusal.stale
      }
      app.unhide()
      guard app.activate(options: []) else { throw Refusal.unavailable }
      let server = WindowServerAPI()
      let animation = Duration.seconds(max(0.1, NSAnimationContext.current.duration))
      let start = ContinuousClock.now
      let bound = min(start + animation * 4, deadline - animation)
      var last: (pid: pid_t?, window: CGWindowID?, spaces: [String: UInt64])?
      var changed = start
      var spaceChanged: ContinuousClock.Instant?
      while true {
        try check()
        let sample = (
          pid: NSWorkspace.shared.frontmostApplication?.processIdentifier,
          window: topOnScreenWindow()?.id,
          spaces: server.currentSpaces() ?? [:]
        )
        let now = ContinuousClock.now
        if let last, last.pid != sample.pid || last.window != sample.window || last.spaces != sample.spaces {
          changed = now
          if last.spaces != sample.spaces { spaceChanged = now }
        }
        last = sample
        if sample.pid == pid && now - changed >= animation
          && (spaceChanged.map { now - $0 >= animation * 2 } ?? true)
        {
          break
        }
        if now >= bound { break }
        usleep(16_000)
      }
    }
    let after = foregroundObservation(pid: pid)
    let changed = ForegroundObservation.change(before: before, after: after)
    try check()
    return [
      "dispatched": activationRequested,
      "foregroundChanged": changed,
      "windowId": after.frontWindow(of: pid),
      "foreground": [
        "requestId": call.toolUseId,
        "targetPid": NSNumber(value: pid),
        "before": before.json,
        "after": after.json,
        "activationRequested": activationRequested,
      ] as Object,
    ] as Object
  }
}
