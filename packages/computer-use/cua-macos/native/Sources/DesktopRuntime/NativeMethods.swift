import AppKit

extension Desktop {
  func operate(
    _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
    admission: WindowAdmission? = nil, tracker: ActivityTracker? = nil,
    stateBytes: Int? = nil, check: @escaping () throws -> Void
  ) throws -> Any {
    if let write = fieldWrite, !write.retained(by: call) { fieldWrite = nil }
    let showReview = try showPreflights.take(call, lease: lease)
    try check()
    let p = call.params
    if call.kind != .getActionSchema {
      _ = try process.validate()
      evidence.evictExpired(grant: call.grant, epoch: call.epoch)
      if call.kind != .getApp { try demand(try p.string("appHandle") == instance) }
    }
    #if DEBUG
      if call.sample {
        guard ownedSample, p["windowId"] != nil else { throw Refusal.forbidden }
        if call.kind != .getState {
          guard let tracker else { throw Refusal.forbidden }
          return try submitFixture(call, lease: lease, deadline: deadline, tracker: tracker, check: check)
        }
      }
    #else
      try demand(!call.sample)
    #endif
    if call.kind != .getState, call.kind != .show, let token = p["windowId"] as? String,
      windowStore.catalog.values.contains(token) { throw WindowDiscovery.NoExposedWindow() }
    switch call.kind {
    case .getCapabilities, .listApps, .findApps, .handoff, .launchApp:
      throw Refusal.forbidden
    case .getApp:
      try demand(try p.string("selector") == app)
      return ["appHandle": instance, "name": label, "bundleId": process.bundle, "running": true]
        as Object
    case .listWindows:
      let before = access.activity
      let rows = try listWindows(baseline: call.toolUseId, deadline: deadline, check: check)
      if authorizedDesktop && !ownedSample && rows.count > 1 {
        // An incomplete sample can still be listed, but cannot authorize show.
        let sample = try? showSample(showContext())
        showPreflights.record(call, lease: lease, sample: sample?.activity == before ? sample : nil)
      }
      return rows
    case .getState, .screenshot, .wait:
      return try observe(call, lease: lease, deadline: deadline, stateBytes: stateBytes, check: check)
    case .activate, .show, .moveWindow, .resizeWindow, .minimizeWindow, .restoreWindow, .closeWindow:
      return try operateWindow(call, lease: lease, deadline: deadline, admission: admission,
        showReview: showReview, check: check)
    case .getActionSchema:
      return try call.actionSchema()
    case .listActions, .performAction, .invoke, .toggleMouse, .mouseMove, .click,
      .setValue, .selectText, .typeText, .paste, .pressKey, .sendKeyEvent, .scroll, .drag:
      let pointer = [.toggleMouse, .mouseMove, .click, .scroll, .drag].contains(call.kind)
      let verify = { [self] in
        try check()
        if pointer, !call.releasesInput, let id = p["windowId"] as? String,
          let identity = windows[id] {
          try tracker?.check(identity, focusing: false, scoped: authorizedDesktop, pointer: true)
        }
      }
      return try access.guarding(activity: access.activity, verify) {
        try operateInput(call, lease: lease, deadline: deadline, admission: admission, check: check)
      }
    }
  }
}
