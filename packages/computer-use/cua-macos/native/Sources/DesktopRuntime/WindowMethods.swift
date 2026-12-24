import AppKit

extension Desktop {
  private func resolveWindowTarget(
    _ call: MethodCall, deadline: ContinuousClock.Instant, check: () throws -> Void
  ) throws -> String {
    // A stale explicit target must never fall back to another document or reopen.
    if let id = call.params["windowId"] as? String {
      if call.kind == .show, windowStore.catalog.values.contains(id) {
        return try displayedWindow(id, deadline: deadline, check: check)
      }
      guard windows[id] != nil else { throw Refusal.stale }
      return id
    }
    guard authorizedDesktop, !ownedSample, call.kind == .show || call.kind == .activate
    else { throw Refusal.forbidden }
    // getApp selects a process. Its initial empty cache says nothing about
    // whether a window exists. Resolve the app-scoped request in this lease.
    if windows.isEmpty && windowStore.catalog.isEmpty && windowSnapshot == nil {
      _ = try listWindows(baseline: call.toolUseId, deadline: deadline, check: check)
    }
    if !windowStore.catalog.isEmpty {
      guard call.kind == .show, let row = publishedWindows.first(where: {
        $0["displayedOnSpace"] as? Bool == true
      }) else { throw WindowDiscovery.NoExposedWindow() }
      return try displayedWindow(row.string("windowId"), deadline: deadline, check: check)
    }
    if windows.count == 1, let only = windows.keys.first { return only }
    if call.kind == .show, windows.isEmpty, windowSnapshot?.rows.isEmpty == true {
      return instance
    }
    throw Refusal.ambiguous
  }

  // A WindowServer-only target can satisfy show without input. Check ownership
  // and Space again. Losing that proof never promotes it to a restore or reopen.
  private func displayedWindow(_ token: String, deadline: ContinuousClock.Instant,
    check: () throws -> Void) throws -> String
  {
    guard authorizedDesktop, !ownedSample,
      let id = windowStore.catalog.first(where: { $0.value == token })?.key
    else { throw WindowDiscovery.NoExposedWindow() }
    let rows = try listWindows(baseline: ref(), deadline: deadline, check: check)
    guard windowStore.catalog[id] == token, rows.contains(where: {
      $0["windowId"] as? String == token && $0["displayedOnSpace"] as? Bool == true
    }) else { throw WindowDiscovery.NoExposedWindow() }
    return token
  }

  func operateWindow(
    _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
    admission: WindowAdmission?, check: () throws -> Void
  ) throws -> Object {
    let p = call.params
    let layout = WindowLayout(rawValue: call.kind.rawValue)
    let target = try resolveWindowTarget(call, deadline: deadline, check: check)
    if call.kind == .show, windowStore.catalog.values.contains(target) {
      try access.requireControl()
      try check()
      return ["windowId": target, "dispatched": false, "foregroundChanged": false]
    }
    try access.windowActivity?.select(target == instance ? nil : target)
    try access.requireControl()
    let argument = try layout?.argument(p)
    if let layout {
      guard let identity = windows[target], let display = identity.pointerDisplay
      else { throw Refusal.stale }
      _ = try layout.destination(argument, from: identity.rect, display: display.bounds)
    }
    guard access.held.releaseAll() else { throw Refusal.cleanupFailed }
    let effect = call.kind.rawValue
    let mechanism = try windowOperation(effect, target: target)
    let plan = WindowCommand(
      lease: lease, operation: call.operation, action: effect,
      target: target, epoch: call.epoch, mechanism: mechanism, deadline: deadline,
      argument: argument)
    let activity = access.activity
    try admission?.admit(plan, access: access, activity: activity)
    let attempt = try plan.run(access: access, activity: activity, resolve: {
      try check()
      return try windowOperation(effect, target: target)
    }) { attempt in
      try performWindowAction(plan, actionID: call.operation, activity: activity, attempt: attempt)
    }
    let sent = attempt.dispatch == .sent
    if let verified = attempt.feedback {
      VisualCoordinator.shared.slot(access, lease: lease, epoch: call.epoch, actionID: call.operation)?
        .follow(verified, revision: 1, activity: activity)
    }
    var result: Object = ["dispatched": sent]
    if call.kind == .show {
      result["windowId"] = target == instance ? NSNull() as Any : target
      result["foregroundChanged"] = false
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
