import AppKit

func methodKey(_ key: String) -> String {
  switch key {
  case "command": return "meta"
  case "control": return "ctrl"
  case "option": return "alt"
  default: return key
  }
}

extension Desktop {
  // A schema lookup is scoped to the last successful listing. A failed
  // refresh must not silently select the previous element.
  private func actions(_ call: MethodCall, _ obs: Observation, _ id: String?) throws -> Any {
    guard let id, let el = obs.elements.first(where: { $0.id == id }) else { throw Refusal.stale }
    try obs.checkTreePath(el)
    try el.validate()
    let command =
      !obs.restrictedWrite && el.enabled && el.id != obs.submission?.element.id
      ? el.catalog.command : nil
    if call.kind == .getActionSchema {
      guard let command, command.name == call.params["action"] as? String else { throw Refusal.stale }
      return [
        // These commands accept no argument, including explicit null.
        "type": "object", "properties": ["argument": ["not": Object()]],
        "required": [String](), "additionalProperties": false,
      ] as Object
    }
    listedAction = (obs.target, obs.id, id)
    return command.map { [$0.name] } ?? []
  }

  func operateInput(
    _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
    check: @escaping () throws -> Void
  ) throws -> Any {
    let p = call.params
    let method = call.kind
    let schema = method == .getActionSchema
    if schema && listedAction == nil { throw Refusal.stale }
    let snapshot = schema ? listedAction?.snapshot : p["snapshotId"] as? String
    let target = try evidence.target(window: schema ? listedAction?.target : p["windowId"] as? String,
      snapshot: snapshot)
    try access.windowActivity?.select(target)
    let held: HeldInputs.Input?
    switch method {
    case .sendKeyEvent: held = .key(methodKey(try p.string("key")))
    case .toggleMouse: held = .button(try p.string("mouseButton"))
    default: held = nil
    }
    if let held {
      try demand(authorizedDesktop && !ownedSample)
      // Key-up and button-up belong to the existing press. Never require a new snapshot.
      if call.releasesInput {
        try requireDelivery(access.releaseHeld(lease: lease, epoch: call.epoch, target: target, input: held))
        hover = nil
        return ["dispatched": true]
      }
    }
    guard let obs = observations[target], snapshot == nil || snapshot == obs.id,
      obs.revision["controlEpoch"] == call.epoch, obs.revision["grantRevision"] == call.grant,
      obs.expires > .now, windows[target]?.window.ax == obs.window.window.ax,
      !minimizedTargets.contains(target), !PixelControl.sensitive(obs.window.title)
    else { throw Refusal.stale }
    try obs.window.check()
    if let pages = obs.pages, try obs.window.documentStamp() != pages.document {
      evidence.discard(target)
      throw Refusal.stale
    }
    try obs.context.check(obs.window.window)
    try access.requireControl()
    let id = schema ? listedAction?.element : p["elementId"] as? String
    if let id { try obs.requireDelivered(id) }
    if method == .listActions || schema { return try actions(call, obs, id) }
    let element = obs.elements.first { el in
      if let id { return el.id == id }
      return obs.context.focus == el.control.node
    }
    let end = min(deadline, obs.expires)
    func input() -> InputDispatch {
      InputDispatch(call: call, lease: lease, observation: obs, deadline: end, activity: access.activity,
        access: access, check: check)
    }
    if let held {
      try demand(p["direction"] as? String == "down" && access.pressMarker != nil)
      let device = input()
      let route = try HeldRoute(input: held, hover: hover, plan: device.plan("CGEventToPid"))
      hover = nil
      try device.send {
        let watch = try route.arm(action: call.operation)
        return try requireDelivery(access.hold(
          .init(lease: lease, action: call.operation, epoch: call.epoch), activity: device.activity,
          target: target, input: held, route: watch))
      }
      return ["dispatched": true]
    }
    try demand(try access.held.inputs(target: target).isEmpty)
    hover = nil
    let shortcut = try method == .pressKey ? Shortcut(params: p) : nil
    let semanticClick =
      method == .click && id != nil && (p["mouseButton"] as? String ?? "left") == "left"
      && (p["clickCount"] as? Int ?? 1) == 1 && (p["holdMs"] as? Int ?? 0) == 0
      && (p["modifiers"] as? [String] ?? []).isEmpty
      && element?.catalog.command?.mechanism == kAXPressAction
    let createsDocument: Bool
    if method == .invoke || semanticClick, let element, let label = element.rawLabel {
      createsDocument = NewDocument.matches(role: element.control.role, label: label)
    } else { createsDocument = shortcut == .newDocument }
    if createsDocument {
      return try createDocument(call, observation: obs, lease: lease, deadline: deadline, check: check)
    }
    defer { if method != .mouseMove { retireObservation(target) } }
    if method == .scroll, !obs.restrictedWrite, let request = try? ScrollRequest(p) {
      let area = try obs.scrollArea(request)
      try confirmLocal(call, observation: obs, element: area, deadline: deadline)
      try input().scroll(request, area: area)
      return ["dispatched": true]
    }
    if !semanticClick && [.mouseMove, .click, .drag, .scroll].contains(method) {
      return try point(input())
    }
    guard let el = element, el.enabled, el.id != obs.submission?.element.id,
      !PixelControl.sensitive(el.label) else { throw Refusal.forbidden }
    let approved = try confirmLocal(call, observation: obs, element: el, deadline: deadline)
    try apply(input(), element: el, shortcut: shortcut, approvalClick: approved)
    if obs.editor != nil && obs.restrictedWrite { finishDocumentWrite() }
    return ["dispatched": true]
  }
}

@discardableResult
func requireDelivery(_ result: KeyGuardian.Result) throws -> Bool {
  switch result {
  case .completed: return true
  case .refused: throw Refusal.forbidden
  case .interrupted: throw Refusal.unconfirmed
  case .isolated: throw Refusal.cleanupFailed
  }
}
