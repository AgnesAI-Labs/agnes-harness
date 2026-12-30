import AppKit

func methodBounds(_ rect: CGRect) -> Object {
  ["x": rect.origin.x, "y": rect.origin.y, "width": rect.width, "height": rect.height]
}

extension Frame {
  func result(_ target: String) -> Object {
    return [
      "windowId": target, "pixelWidth": width, "pixelHeight": height,
      "bounds": methodBounds(bounds), "coordinateSpace": "screenshot-pixels",
      "mimeType": "image/png", "data": png.base64EncodedString(),
    ]
  }
}

extension WindowStore {
  func metadataState(app: String, requested: String, after prior: WindowStore) throws -> Object {
    _ = try refreshedMetadata(requested, after: prior)
    // Echo the request for correlation. Only windows publishes current references.
    return ["appHandle": app, "windowId": requested, "snapshotId": ref(),
      "tree": "", "windows": published, "truncated": true, "hasUnreadableElements": true]
  }
}

extension WindowIdentity {
  func forTree(includeMenus: Bool, budget: AXReadBudget) throws -> WindowIdentity {
    let scope = try window.validateTreeRoot(includeMenus: includeMenus, budget: budget)
    if let prior = window.readScope {
      guard scope.roots == prior.roots, scope.listed == prior.listed else { throw Refusal.stale }
    }
    var ref = window
    ref.readScope = scope
    var result = try WindowIdentity(ref, catalogID: catalogID)
    guard result.rect == rect, result.title == title else { throw Refusal.stale }
    result.layout = layout && !scope.readOnly
    result.placement = placement
    result.priorID = priorID
    return result
  }

  func checkTree(budget: AXReadBudget) throws {
    guard let scope = window.readScope,
      try window.validateTreeRoot(includeMenus: scope.menu != nil, budget: budget) == scope,
      attributesCurrent else { throw Refusal.stale }
  }
}

extension Desktop {
  func observe(
    _ call: MethodCall, lease: String, deadline limit: ContinuousClock.Instant,
    stateBytes: Int?, check: @escaping () throws -> Void
  ) throws -> Object {
    if call.kind == .getState {
      return try observeState(call, lease: lease, deadline: limit, check: check)
    }
    return try observeLegacy(call, lease: lease, deadline: limit, stateBytes: stateBytes, check: check)
  }

  // State reads are projected directly from the application/window AX tree.
  // The returned text tree and decimal element references are the source of
  // truth for subsequent semantic element actions.
  func observeState(
    _ call: MethodCall, lease: String, deadline limit: ContinuousClock.Instant,
    check: @escaping () throws -> Void
  ) throws -> Object {
    try access.check(lease, call.epoch)
    try check()
    let params = call.params
    guard params["cursor"] == nil else { throw Refusal.stale }
    let maxElements = params["maxElements"] == nil ? 5000 : try params.number("maxElements")
    let maxDepth = params["maxDepth"] == nil ? 50 : try params.number("maxDepth")
    try AXTraversal.validate(depth: maxDepth, limit: maxElements)
    let details = params["details"] as? Bool == true
    let includeMenus = params["includeMenus"] as? Bool == true
    guard !includeMenus || (authorizedDesktop && !ownedSample) else { throw Refusal.forbidden }
    let requestedRaw = params["windowId"] as? String
    _ = try listWindows(baseline: call.toolUseId, deadline: limit, check: check)
    let publicTarget: String?
    if let requestedRaw {
      if let token = windowStore.internalID(for: requestedRaw),
        let id = windowStore.publicID(for: token)
      {
        publicTarget = String(id)
      } else if let id = CGWindowID(requestedRaw), id > 0, String(id) == requestedRaw,
        observedWindowRows(target: requestedRaw).contains(where: {
          ($0["windowId"] as? String) == requestedRaw
        })
      {
        publicTarget = requestedRaw
      } else {
        throw Refusal.stale
      }
    } else {
      publicTarget = nil
    }
    let windows = observedWindowRows(target: publicTarget)
    if let publicTarget,
      windowStore.isMetadataTarget(publicTarget) ||
        windows.contains(where: {
          ($0["windowId"] as? String) == publicTarget && $0["metadataOnly"] as? Bool == true
        })
    {
      let snapshot = recordElementSnapshot(windowID: publicTarget, elements: [:])
      let focused = focusedWindowIDValue() as? String
      let focusedValue: Any = focused.flatMap { id in
        windows.contains { ($0["windowId"] as? String) == id } ? id : nil
      } ?? NSNull()
      return [
        "appHandle": instance, "windowId": publicTarget,
        "focusedWindowId": focusedValue, "snapshotId": snapshot, "tree": "",
        "windows": windows, "truncated": false, "hasUnreadableElements": true,
      ] as Object
    }
    let projection = try projectStateText(
      requestedWindow: publicTarget, includeMenus: includeMenus, details: details,
      maxElements: maxElements, maxDepth: maxDepth, check: check)
    let snapshot = recordElementSnapshot(windowID: publicTarget, elements: projection.indexed)
    var state: Object = [
      "appHandle": instance,
      "windowId": publicTarget.map { $0 as Any } ?? NSNull(),
      "focusedWindowId": projection.focused.map { $0 as Any } ?? NSNull(),
      "snapshotId": snapshot, "tree": projection.tree,
      "windows": windows, "truncated": projection.truncated,
    ]
    if projection.unreadable { state["hasUnreadableElements"] = true }
    try check()
    return state
  }

  func observeLegacy(
    _ call: MethodCall, lease: String, deadline limit: ContinuousClock.Instant,
    stateBytes: Int?, check: @escaping () throws -> Void
  ) throws -> Object {
    try access.check(lease, call.epoch)
    try check()
    let params = call.params
    let deadline = call.kind == .screenshot ? limit : min(limit, .now + .seconds(4))
    if let cursor = params["cursor"] as? String {
      guard call.kind == .getState, let target = params["windowId"] as? String,
        let stateBytes else { throw Refusal.stale }
      return try continueState(call, lease: lease, target: target, cursor: cursor,
        deadline: limit, byteLimit: stateBytes, check: check)
    }
    switch call.kind {
    case .getState where params["windowId"] == nil:
      let rows = try listWindows(baseline: call.toolUseId, deadline: limit, check: check)
      guard authorizedDesktop, !ownedSample else {
        return [
          "appHandle": instance, "windowId": NSNull(), "focusedWindowId": NSNull(),
          "snapshotId": ref(), "tree": "", "windows": rows, "truncated": false,
        ] as Object
      }
      let maxElements = params["maxElements"] == nil ? 5000 : try params.number("maxElements")
      let maxDepth = params["maxDepth"] == nil ? 50 : try params.number("maxDepth")
      try AXTraversal.validate(depth: maxDepth, limit: maxElements)
      let projection = try projectStateText(
        requestedWindow: nil, includeMenus: params["includeMenus"] as? Bool == true,
        details: params["details"] as? Bool == true, maxElements: maxElements,
        maxDepth: maxDepth, check: check)
      let snapshot = recordElementSnapshot(windowID: nil, elements: projection.indexed)
      var state: Object = [
        "appHandle": instance, "windowId": NSNull(),
        "focusedWindowId": projection.focused ?? NSNull(), "snapshotId": snapshot,
        "tree": projection.tree, "windows": rows, "truncated": projection.truncated,
      ]
      if projection.unreadable { state["hasUnreadableElements"] = true }
      return state
    case .wait:
      return try waitForObservation(
        WindowWait(params), grant: call.grant, epoch: call.epoch, lease: lease, check: check)
    case .getState, .screenshot: break
    default: throw Refusal.forbidden
    }
    let screenshot = call.kind == .screenshot
    let requestedTarget = try params.string("windowId")
    let target = windowStore.internalID(for: requestedTarget) ?? requestedTarget
    let publicTarget = windowStore.publicID(for: target).map(String.init) ?? requestedTarget
    try access.windowActivity?.select(target)
    if tracksObservations { try access.observeActivity(access.activity) }
    if call.history {
      // A separately authorized thumbnail cannot refresh, replace, or extend
      // the observation that the pending user action was reviewed against.
      try demand(authorizedDesktop && !ownedSample && screenshot)
      let identity = try windowStore.readable(target)
      try identity.check()
      let (frame, _) = try screenshotFrame(identity, nodes: [], maxEdge: 320, check: check)
      try check()
      try identity.check()
      try frame.checkDelivery(id: identity.screenID, bounds: identity.rect, current: identity.captureCurrent)
      return frame.result(publicTarget)
    }
    // A failed recapture must not leave the previous write reference usable.
    evidence.discard(target)
    let genericScreenshot = call.kind == .screenshot && authorizedDesktop && !ownedSample
    var genericShotTarget: WindowScreenshotTarget?
    var genericShotFrame: Frame?
    if genericScreenshot {
      guard params["cursor"] == nil else { throw SnapshotStale() }
      _ = try StateOptions(params, screenshot: true)
      try access.check(lease, call.epoch)
      let required = MethodAccess(.screenshot, params)
      try demand(desktopAvailable() && required.permits(
        accessibility: Permissions.accessibilityGranted, screen: CGPreflightScreenCaptureAccess()))
      _ = try process.validate()
      guard let id = CGWindowID(publicTarget), id > 0, String(id) == publicTarget else {
        throw WindowUnavailable()
      }
      let captureTarget = try WindowScreenshotTarget.live(owner: process, id: id)
      // The Host reserves two seconds of the RPC deadline for transferring the PNG.
      let captureDeadline = limit - .seconds(2)
      let checkCapture = { [access] in
        try Task.checkCancellation()
        try check()
        try access.check(lease, call.epoch)
        guard ContinuousClock.now < captureDeadline else { throw CaptureTimeout() }
      }
      let frame = try pixelBudget.capture(.screenshot, check: checkCapture) {
        try captureTarget.captureBlocking(check: checkCapture)
      }
      try captureTarget.validate()
      try check()
      try frame.checkDelivery(id: captureTarget.id, bounds: captureTarget.bounds, current: true)
      genericShotTarget = captureTarget
      genericShotFrame = frame
      let identity = windowStore.identities[target]
      if identity == nil || identity!.window.readOnly || identity!.rect != captureTarget.bounds {
        let revision = evidence.nextRevision(grant: call.grant, epoch: call.epoch)
        evidence.recordPixel(
          PixelObservation(
            target: target, window: captureTarget.id, pid: process.pid,
            bounds: captureTarget.bounds,
            geometry: FrameGeometry(bounds: frame.bounds, width: frame.width, height: frame.height),
            regions: frame.regions, snapshotId: call.toolUseId,
            expires: .now + PixelObservation.lifetime, revision: revision,
            identity: identity))
        lightWindow(call, lease: lease, window: captureTarget.id)
        return frame.result(publicTarget)
      }
    }
    if call.kind == .getState, windowStore.catalog.values.contains(target) {
      // Refresh ownership and discard vanished references. A metadata-only
      // window is still a valid observation with an empty tree.
      guard params["cursor"] == nil else { throw Refusal.stale }
      let prior = windowStore
      _ = try listWindows(baseline: ref(), deadline: deadline, check: check)
      try check()
      try access.check(lease, call.epoch)
      _ = try windowStore.refreshedMetadata(target, after: prior)
      let snapshot = recordElementSnapshot(windowID: target, elements: [:])
      return [
        "appHandle": instance, "windowId": target,
        "focusedWindowId": focusedWindowIDValue(),
        "snapshotId": snapshot, "tree": "", "windows": publishedWindows, "truncated": false,
      ] as Object
    }
    if call.kind != .screenshot,
      let prior = (priorWindows ?? windowStore).identities[target],
      priorWindows != nil || !prior.attributesCurrent
    {
      // A read can refresh metadata, never a write or a history thumbnail.
      // Do not expose this internal sample as the tool's wait baseline.
      _ = try listWindows(baseline: ref(), deadline: deadline, check: check)
      try access.windowActivity?.select(target)
    }
    let listed: WindowIdentity
    if genericShotTarget != nil {
      guard let current = windowStore.identities[target], !current.window.readOnly else {
        throw WindowChanged()
      }
      listed = current
    } else {
      listed = try windowStore.readable(target)
    }
    let options = try StateOptions(params, screenshot: screenshot)
    guard !options.includeMenus || (authorizedDesktop && !ownedSample) else { throw Refusal.forbidden }
    let readDeadline = screenshot ? deadline : limit
    let checkLease = { [access] in
      try Task.checkCancellation()
      try check()
      try access.check(lease, call.epoch)
      guard .now < readDeadline else { throw Refusal.unavailable }
    }
    let required = MethodAccess(call.kind, params)
    let validate = {
      try checkLease()
      try demand(desktopAvailable() && required.permits(
        accessibility: Permissions.accessibilityGranted, screen: CGPreflightScreenCaptureAccess()))
    }
    try validate()
    let budget = AXReadBudget(recoveryCalls: options.limit, deadline: readDeadline, check: checkLease)
    let identity: WindowIdentity
    if screenshot {
      if genericShotTarget == nil { try listed.check() }
      identity = listed
    } else {
      identity = try listed.forTree(includeMenus: options.includeMenus, budget: budget)
    }
    let context = AXContext(identity.window)
    let document = screenshot ? nil : try identity.documentStamp()
    // Real screenshots always use the independent privacy traversal. The
    // isolated sample needs a private tree to locate its single safe checkbox.
    let tree = screenshot && !ownedSample ? AXReadResult(controls: SnapshotRows<ElementState>()) :
      try readTree(identity, context: context, options: options, budget: budget, validate: validate)
    let frame: Frame?
    let inspection: PixelInspection?
    if screenshot {
      if let genericShotFrame {
        frame = genericShotFrame
        inspection = nil
      } else {
        (frame, inspection) = try screenshotFrame(identity, nodes: Array(tree.controls), check: validate)
      }
    } else {
      frame = nil
      inspection = nil
    }

    try validate()
    let revision = evidence.nextRevision(grant: call.grant, epoch: call.epoch)
    let complete = !screenshot && tree.complete
    let editor = call.kind == .getState && !identity.window.readOnly
      ? try? documentProtection?.receiver(identity, focus: context.focus, activity: access.activity, budget: budget)
      : nil
    let verified = editor.map { candidate in
      tree.controls.filter { candidate.matches($0, revision) }.count == 1
    } ?? false
    // Match the coordinate lifetime of CG-only Desktop screenshots.
    // A shorter AX-backed lease could expire during model inference.
    let duration = genericScreenshot ? PixelObservation.lifetime
      : Duration.seconds(!screenshot && model ? 30 : 15)
    var observation = Observation(
      target: target, window: identity, elements: screenshot ? SnapshotRows() : tree.controls,
      depth: options.depth, limit: options.limit, revision: revision,
      expires: .now + duration, editor: verified ? editor : nil,
      requiresCreatedEditor: needsCreatedEditor, context: context, complete: complete)
    observation.allowsPaste = clipboard && !screenshot && !identity.window.readOnly
    if complete && !identity.window.readOnly {
      observation.submission = Submission.capture(
        tree.controls, owned: ownedSample, context: context, revision: revision["observationSeq"]!)
    }
    if call.sample {
      guard ownedSample, !observation.restrictedWrite, let submission = observation.submission,
        submission.state.matchesFixture else { throw Refusal.forbidden }
      try submission.check()
      observation.sampleStamp = ActivityTracker.stamp(access)
    }
    var pixels: PixelBaseline?
    if let frame {
      observation.id = call.toolUseId
      observation.visual = FrameBinding(
        window: frame.window,
        geometry: FrameGeometry(bounds: frame.bounds, width: frame.width, height: frame.height),
        regions: frame.regions,
        focus: inspection.flatMap { FrameBinding.verifiedFocus(identity, context, $0) },
        thumbnail: frame.thumbnail, inspection: inspection)
      if !ownedSample { pixels = try PixelBaseline(observation: observation.id, frame: frame) }
    }
    let result: Object
    if let frame {
      try demand(screenshot)
      result = frame.result(publicTarget)
    } else {
      guard call.kind == .getState, try identity.documentStamp() == document else { throw Refusal.stale }
      let pages = StatePages(
        lease: lease, app: instance, window: target, snapshot: observation.id, windows: publishedWindows,
        options: options, order: try observation.pageOrder(check: checkLease),
        limits: tree.limits, unreadable: tree.hasUnreadableElements, document: document)
      observation.pages = pages
      // Direct in-process observations have no transport header.
      let byteLimit = try stateBytes ?? AuthenticatedLane.resultByteLimit(requestID: call.operation, sequence: 1)
      _ = try pages.read(cursor: nil, byteLimit: byteLimit, check: checkLease) { index in
        observation.stateRow(index, details: options.details)
      }
      result = try pages.read(cursor: nil, byteLimit: byteLimit, check: checkLease) { index in
        observation.stateRow(index, details: options.details)
      }
    }
    observation.windowBaseline = capturedWindow(observation)
    if screenshot {
      if let genericShotTarget {
        try genericShotTarget.validate()
      } else {
        try identity.check()
      }
    } else {
      try identity.checkTree(budget: budget)
    }
    if let frame {
      try demand(frame.captured + frame.lifetime > .now)
      if !ownedSample {
        if let genericShotTarget {
          try frame.checkDelivery(
            id: genericShotTarget.id, bounds: genericShotTarget.bounds, current: true)
        } else {
          try frame.checkDelivery(
            id: identity.screenID, bounds: identity.rect, current: identity.captureCurrent)
        }
      }
    }
    if let focus = observation.visual?.focus {
      try context.check(identity.window)
      try demand(
        context.focus == focus.element && focus.element.read(kAXFocusedAttribute) as? Bool == true)
    }
    try validate()
    evidence.record(observation, pixels: pixels)
    if authorizedDesktop && !ownedSample {
      VisualCoordinator.shared.slot(access, lease: lease, epoch: call.epoch)?
        .follow(observation, activity: access.activity)
    }
    return result
  }

  private func continueState(
    _ call: MethodCall, lease: String, target: String, cursor: String,
    deadline: ContinuousClock.Instant, byteLimit: Int, check: @escaping () throws -> Void
  ) throws -> Object {
    guard let obs = observations[target], let pages = obs.pages, pages.lease == lease,
      pages.accepts(cursor), obs.revision["grantRevision"] == call.grant,
      obs.revision["controlEpoch"] == call.epoch else { throw Refusal.stale }
    do {
      let verify = { [access] in
        try Task.checkCancellation()
        try check()
        try access.check(lease, call.epoch)
        guard .now < obs.expires else { throw Refusal.stale }
        guard .now < deadline else { throw Refusal.unavailable }
      }
      try verify()
      try access.windowActivity?.select(target)
      let identity = try windowStore.readable(target)
      guard obs.window.sameWindow(as: identity) else { throw Refusal.stale }
      let budget = AXReadBudget(recoveryCalls: obs.limit, deadline: min(obs.expires, deadline), check: verify)
      try obs.window.checkTree(budget: budget)
      try obs.checkPageVersion(pages, budget: budget, check: verify)
      let result = try pages.read(cursor: cursor, byteLimit: byteLimit, check: verify) { index in
        let element = obs.elements[index]
        try element.validate()
        return obs.stateRow(index, details: pages.options.details)
      }
      try obs.window.checkTree(budget: budget)
      guard try obs.window.documentStamp() == pages.document else { throw Refusal.stale }
      try verify()
      return result
    } catch {
      evidence.discard(target)
      throw error
    }
  }
}

extension Observation {
  // Sensitive labels stay in native state for refusal checks, but the model
  // sees an empty redacted row while the rest of the tree remains usable.
  static func stateLabel(_ label: String) -> String {
    PixelControl.sensitive(label) ? "" : label
  }

  func stateRow(_ index: Int, details: Bool) -> Object {
    let el = elements[index]
    let redacted = PixelControl.sensitive(el.label)
    let addressable = !window.window.readOnly && permitsElement(el)
    var node: Object = [
      "elementId": el.id, "role": el.control.role, "label": Self.stateLabel(el.label),
      "enabled": el.enabled, "depth": el.control.depth,
    ]
    if redacted { node["redacted"] = true }
    el.control.identity?.describeCoverage(in: &node)
    if let text = el.text {
      node["hasValue"] = !(el.value ?? "").isEmpty
      if addressable || editor?.matches(el, revision) == true {
        node["editable"] = text.edit != nil
      }
    }
    if let focus = context.focus, CFEqual(el.control.node, focus) { node["focused"] = true }
    if let command = el.catalog.command, command.disclosure { node["expanded"] = command.before }
    if case .toggle(let checked) = el.catalog.setting { node["checked"] = checked }
    if details {
      if addressable, let setting = el.catalog.setting { node["setting"] = setting.schema() }
      node["actions"] = addressable
        ? el.catalog.command.map { [$0.name] } ?? [] : []
      if let rect = el.frame { node["bounds"] = methodBounds(rect) }
    }
    if sampleStamp != nil && submission?.element.id == el.id { node["actions"] = [kAXPressAction] }
    return node
  }
}
