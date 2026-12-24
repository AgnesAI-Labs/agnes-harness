import AppKit

extension InputDispatch {
  func scroll(_ request: ScrollRequest, area: ElementState) throws {
    let scroll = try ScrollTarget(request, element: area)
    try send {
      try scroll.send {
        try area.validate()
        try scroll.check(ScrollTarget(request, element: observation.scrollArea(request)))
        try beforeSend()
      }
    }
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
    let pointer = try PointerPlan(PointerRequest(method: call.method, params: call.params), input.observation)
    let device = input.plan(pointer.receiver.usesAX ? kAXPressAction : "CGEventToPid")
    let scope = PointerHover.scope(device)
    try input.send {
      try requireDelivery(pointer.send(device, action: call.operation) {
        try pointer.check(unchanged: true)
        try input.beforeSend()
      })
    }
    if call.kind == .mouseMove {
      guard scope == PointerHover.scope(device) else { throw Refusal.unconfirmed }
      hover = PointerHover(scope: scope, anchor: pointer.start)
      return ["dispatched": true, "hoverRoute": "window-message", "systemPointerMoved": false]
    }
    return ["dispatched": true]
  }
}
