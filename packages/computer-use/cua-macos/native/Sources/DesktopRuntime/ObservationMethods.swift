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

extension Desktop {
  func observe(
    _ call: MethodCall, lease: String, deadline limit: ContinuousClock.Instant,
    check: @escaping () throws -> Void
  ) throws -> Object {
    try access.check(lease, call.epoch)
    try check()
    let params = call.params
    let deadline = min(limit, .now + .seconds(4))
    switch call.kind {
    case .getState where params["windowId"] == nil:
      // An app-level read never chooses an arbitrary sibling or authorizes an element.
      let rows = try listWindows(baseline: call.toolUseId, deadline: limit, check: check)
      return [
        "appHandle": instance, "windowId": NSNull(), "snapshotId": ref(),
        "tree": "", "windows": rows, "truncated": false,
      ] as Object
    case .wait:
      return try waitForObservation(
        WindowWait(params), grant: call.grant, epoch: call.epoch, lease: lease, check: check)
    case .getState, .screenshot: break
    default: throw Refusal.forbidden
    }
    let screenshot = call.kind == .screenshot
    let target = try params.string("windowId")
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
      try frame.checkDelivery(id: identity.screenID, bounds: identity.rect, current: identity.screenCurrent)
      return frame.result(target)
    }
    // A failed recapture must not leave the previous write reference usable.
    evidence.discard(target)
    if call.kind == .getState, windowStore.catalog.values.contains(target) {
      // Refresh ownership and discard vanished references. Never fabricate
      // controls, an actionable snapshot or a selected sibling from metadata.
      guard params["cursor"] == nil else { throw Refusal.stale }
      let prior = windowStore
      _ = try listWindows(baseline: ref(), deadline: deadline, check: check)
      try check()
      try access.check(lease, call.epoch)
      return try windowStore.metadataState(app: instance, requested: target, after: prior)
    }
    if let prior = (priorWindows ?? windowStore).identities[target],
      priorWindows != nil || !prior.attributesCurrent {
      // A read can refresh metadata, never a write or a history thumbnail.
      // Do not expose this internal sample as the tool's wait baseline.
      _ = try listWindows(baseline: ref(), deadline: deadline, check: check)
      try access.windowActivity?.select(target)
    }
    let identity = try windowStore.readable(target)
    try identity.check()
    let options = try StateOptions(params)
    let readDeadline = screenshot ? deadline : limit
    let checkLease = { [access] in
      try Task.checkCancellation()
      try check()
      try access.check(lease, call.epoch)
      guard .now < readDeadline else { throw Refusal.unavailable }
    }
    let validate = {
      try checkLease()
      try demand(desktopAvailable() && Permissions.probe().ready)
    }
    try validate()
    let context = AXContext(identity.window)
    // Real screenshots always use the independent privacy traversal. The
    // isolated sample needs a private tree to locate its single safe checkbox.
    let tree = screenshot && !ownedSample ? AXSnapshot<ElementState>() :
      try readTree(
        identity, context: context, options: options, deadline: readDeadline, check: checkLease,
        validate: validate)
    let frame: Frame?
    let inspection: PixelInspection?
    if screenshot {
      (frame, inspection) = try screenshotFrame(identity, nodes: tree.controls, check: validate)
    } else {
      frame = nil
      inspection = nil
    }

    try validate()
    let revision = evidence.nextRevision(grant: call.grant, epoch: call.epoch)
    let complete = !screenshot && tree.complete
    let editor = screenshot ? nil : createdEditor
    let verified = editor.map { candidate in
      tree.controls.filter { candidate.matches($0, revision) }.count == 1
        && candidate.current(access.activity)
    } ?? false
    let duration = screenshot ? 8000 : (model ? 30000 : 15000)
    var observation = Observation(
      target: target, window: identity, elements: screenshot ? [] : tree.controls,
      depth: options.depth, limit: options.limit, revision: revision,
      expires: .now + .milliseconds(duration), editor: verified ? editor : nil,
      restrictedWrite: !complete || needsCreatedEditor, context: context, complete: complete)
    observation.allowsPaste = clipboard && !screenshot
    if complete {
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
    let result = try methodObservation(
      call.kind, observation, frame, details: options.details, truncated: !tree.limits.isEmpty,
      unreadable: tree.hasUnreadableElements)
    observation.windowBaseline = capturedWindow(observation)
    try identity.check()
    if let frame {
      try demand(frame.captured + .seconds(3) > .now)
      if !ownedSample {
        try frame.checkDelivery(id: identity.screenID, bounds: identity.rect, current: identity.screenCurrent)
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

  func methodObservation(
    _ method: CUAProtocol.Method, _ obs: Observation, _ frame: Frame?, details: Bool,
    truncated: Bool, unreadable: Bool
  ) throws -> Object {
    if let frame {
      try demand(method == .screenshot)
      return frame.result(obs.target)
    }
    try demand(method == .getState)
    let tree = try obs.elements.map { el -> String in
      var node: Object = [
        "elementId": el.id, "role": el.control.role, "label": el.label,
        "enabled": el.enabled, "depth": el.control.depth,
      ]
      if let text = el.text {
        node["hasValue"] = !(el.value ?? "").isEmpty
        if !obs.restrictedWrite || obs.editor?.matches(el, obs.revision) == true {
          node["editable"] = text.edit != nil
        }
      }
      if let focus = obs.context.focus, CFEqual(el.control.node, focus) { node["focused"] = true }
      if let command = el.catalog.command, command.disclosure { node["expanded"] = command.before }
      if case .toggle(let checked) = el.catalog.setting { node["checked"] = checked }
      if details {
        if !obs.restrictedWrite, let setting = el.catalog.setting { node["setting"] = setting.schema() }
        node["actions"] = !obs.restrictedWrite && el.enabled && obs.submission?.element.id != el.id
          ? el.catalog.command.map { [$0.name] } ?? [] : []
        if let rect = el.frame { node["bounds"] = methodBounds(rect) }
      }
      if obs.sampleStamp != nil && obs.submission?.element.id == el.id { node["actions"] = [kAXPressAction] }
      return String(
        decoding: try JSONSerialization.data(withJSONObject: node, options: [.sortedKeys]),
        as: UTF8.self)
    }.joined(separator: "\n")
    return [
      "appHandle": instance, "windowId": obs.target, "snapshotId": obs.id, "tree": tree,
      "windows": publishedWindows, "truncated": truncated, "hasUnreadableElements": unreadable,
    ]
  }
}
