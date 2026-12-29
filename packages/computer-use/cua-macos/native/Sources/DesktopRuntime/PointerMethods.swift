import AppKit

extension InputDispatch {
  func presentMove(at point: CGPoint) {
    guard let slot = VisualCoordinator.shared.slot(access, lease: lease, epoch: call.epoch,
      actionID: call.operation), let stream = slot.follow(observation, activity: activity)
    else { return }
    VisualCoordinator.shared.post(stream, point: point, event: .move)
  }

  func scroll(_ request: ScrollRequest, area: ElementState) throws {
    let scroll = try ScrollTarget(request, element: area)
    try send {
      try scroll.send {
        try area.validate()
        try scroll.check(ScrollTarget(request, element: observation.scrollArea(request)))
        try beforeSend()
      }
    }
    presentMove(at: request.point(in: observation.window.rect))
  }
}

extension Desktop {
  // Only the trusted caller can select the semantic route for an admitted
  // move. A refusal on this route must never fall through to a PID event.
  func point(_ input: InputDispatch, semanticHover: AXHover<AXUIElement>?) throws -> Object {
    guard input.call.semanticHover == (semanticHover != nil) else { throw Refusal.forbidden }
    if let semanticHover {
      hover = nil
      let obs = input.observation
      let authorized = authorizedDesktop && !ownedSample && !needsCreatedEditor
        && input.access === access && input.call.params["appHandle"] as? String == instance
        && observations[obs.target]?.id == obs.id && windows[obs.target]?.sameWindow(as: obs.window) == true
        && (obs.pages == nil || obs.pages?.lease == input.lease)
      return try input.move(semanticHover, authorized: authorized)
    }
    try demand((authorizedDesktop || ownedSample) && !needsCreatedEditor &&
      access.pressMarker != nil && CGPreflightPostEventAccess() && CGPreflightListenEventAccess())
    let call = input.call
    let request = try PointerRequest(
      method: call.method, params: call.params, drag: dragTiming,
      resolvingWindowId: call.params["windowId"] == nil ? nil : input.observation.target)
    let pointer = try PointerPlan(request, input.observation)
    let device = input.plan(pointer.mechanism)
    let scope = PointerHover.scope(device)
    try input.send {
      try requireDelivery(pointer.send(device, action: call.operation, beforeSend: input.beforeSend))
    }
    if call.kind == .mouseMove {
      guard scope == PointerHover.scope(device) else { throw Refusal.unconfirmed }
      hover = PointerHover(scope: scope, anchor: pointer.start)
      return ["dispatched": true, "hoverRoute": "window-message", "systemPointerMoved": false]
    }
    return ["dispatched": true]
  }
}
