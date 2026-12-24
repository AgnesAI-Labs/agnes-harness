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
  func point(_ input: InputDispatch) throws -> Object {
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
