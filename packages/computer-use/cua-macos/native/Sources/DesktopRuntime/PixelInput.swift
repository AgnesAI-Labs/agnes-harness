import AppKit
import MacPrivateAPI

private enum PixelStep {
  case move(CGPoint)
  case wheel
  case down(Int, PointerRequest.Button, Int)
  case drag(CGPoint, Int, Int, Int)
  case up(Int, PointerRequest.Button)
}

private struct PixelPreflight {
  let observation: PixelObservation
  let request: PointerRequest
  let layer: WindowLayer
  let handles: [PreparedPIDEvent]
  let steps: [PixelStep]
  let startPoint: CGPoint?
  let endPoint: CGPoint?
  let gesture: VisualGesture
}

// Window-local coordinate input authorized by a delivered screenshot. The
// sender validates the owner process, exact CG window and source observation
// again before posting any prepared event.
extension Desktop {
  private func verifiedPixelWindow(_ observation: PixelObservation) throws -> WindowLayer {
    _ = try process.validate()
    guard process.pid == observation.pid, observation.window != kCGNullWindowID,
      observation.bounds.isFiniteRect, !observation.bounds.isEmpty
    else { throw Refusal.stale }
    guard let records = try? WindowLayer.catalog(pid: observation.pid) else {
      throw Refusal.unavailable
    }
    let matches = records.filter { $0.0.id == observation.window }
    guard matches.count == 1, let match = matches.first else { throw Refusal.stale }
    let layer = match.0
    guard layer.pid == observation.pid, layer.layer == 0, layer.alpha == 1,
      layer.bounds == observation.bounds else { throw Refusal.stale }
    guard !PixelControl.sensitive(match.1) else { throw Refusal.forbidden }
    // Window-directed events follow the verified receiver even while it is
    // ordered out or on another Space. Callers verify the effect with a
    // fresh screenshot rather than assuming dispatch changed the UI.
    return layer
  }

  private func pixelMouseEvent(
    _ source: CGEventSource, type: CGEventType, point: CGPoint,
    button: PointerRequest.Button, flags: CGEventFlags, clicks: Int
  ) throws -> CGEvent {
    guard let event = CGEvent(
      mouseEventSource: source, mouseType: type, mouseCursorPosition: point,
      mouseButton: button.cg)
    else { throw Refusal.unavailable }
    event.location = point
    event.flags = flags
    event.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
    event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.cg.rawValue))
    return event
  }

  // Returns the prepared events in posting order plus the down/up boundaries
  // needed to release a pressed button when a later check fails.
  private func preparePixelEvents(
    _ request: PointerRequest, observation: PixelObservation, bounds: CGRect,
    acceptance: PrivateAcceptance, postAllowed: Bool
  ) throws -> (handles: [PreparedPIDEvent], steps: [PixelStep]) {
    guard let source = CGEventSource(stateID: .privateState) else { throw Refusal.unavailable }
    let startEndpoint = request.start
    let pixel = request.space == .pixel
    func point(_ endpoint: PointerRequest.Endpoint) throws -> CGPoint {
      guard case .point(let x, let y) = endpoint else { throw Refusal.forbidden }
      let value = try observation.geometry.pointer(
        x, y, pixel: pixel, revealed: observation.regions)
      guard observation.bounds.contains(value) else { throw Refusal.forbidden }
      return value
    }
    func moveInput(_ point: CGPoint, group: Int64, button: PointerRequest.Button) throws
      -> (CGEvent, WindowPointerEvent)
    {
      let event = try pixelMouseEvent(source, type: .mouseMoved, point: point,
        button: button, flags: [], clicks: 0)
      return (event, WindowPointerEvent(event, group: group, number: button == .left ? 2 : nil))
    }
    let group = Int64(bitPattern: DispatchTime.now().uptimeNanoseconds)
    var events = [CGEvent]()
    var inputs = [WindowPointerEvent]()
    var steps = [PixelStep]()
    func append(_ event: CGEvent, _ input: WindowPointerEvent, _ step: PixelStep) {
      events.append(event)
      inputs.append(input)
      steps.append(step)
    }
    switch request.operation {
    case .move:
      let start = try point(startEndpoint)
      let (event, input) = try moveInput(start, group: group, button: .left)
      append(event, input, .move(start))
    case .scroll(let dx, let dy):
      let start = try point(startEndpoint)
      let (move, input) = try moveInput(start, group: group, button: .left)
      append(move, input, .move(start))
      guard let wheel = CGEvent(
        scrollWheelEvent2Source: source, units: .line, wheelCount: 2,
        wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)
      else { throw Refusal.unavailable }
      wheel.location = start
      wheel.flags = []
      append(wheel, WindowPointerEvent(wheel), .wheel)
    case .click(let press):
      let start = try point(startEndpoint)
      if press.count == 2 {
        guard press.permitsTiming(interval: NSEvent.doubleClickInterval) else {
          throw Refusal.forbidden
        }
      }
      let (move, input) = try moveInput(start, group: group, button: press.button)
      append(move, input, .move(start))
      for index in 1...press.count {
        let down = try pixelMouseEvent(source, type: press.button.down, point: start,
          button: press.button, flags: press.flags, clicks: index)
        append(
          down,
          WindowPointerEvent(down, group: group,
            number: press.button == .left ? 3 : nil),
          .down(index, press.button, press.duration))
        let up = try pixelMouseEvent(source, type: press.button.up, point: start,
          button: press.button, flags: press.flags, clicks: index)
        append(
          up,
          WindowPointerEvent(up, group: group,
            number: press.button == .left ? 3 : nil),
          .up(index, press.button))
      }
    case .drag(let press, let destination):
      let start = try point(startEndpoint)
      let end = try point(destination)
      guard press.count == 1, let path = PointerDragPath(from: start, to: end, drag: press.drag)
      else { throw Refusal.forbidden }
      let down = try pixelMouseEvent(source, type: press.button.down, point: start,
        button: press.button, flags: press.flags, clicks: 1)
      append(down, WindowPointerEvent(down, group: group, drag: true),
        .down(1, press.button, press.duration))
      for step in 1...path.steps {
        let at = path.point(step)
        let event = try pixelMouseEvent(source, type: press.button.drag, point: at,
          button: press.button, flags: press.flags, clicks: 1)
        append(event, WindowPointerEvent(event, group: group, drag: true),
          .drag(at, step, path.steps, press.duration))
      }
      let up = try pixelMouseEvent(source, type: press.button.up, point: end,
        button: press.button, flags: press.flags, clicks: 1)
      append(up, WindowPointerEvent(up, group: group, drag: true), .up(1, press.button))
    }
    let server = WindowServerAPI()
    guard let handles = server.prepareWindow(
      inputs, pid: observation.pid, windowID: observation.window, bounds: bounds,
      accepted: acceptance, postAllowed: postAllowed), handles.count == events.count
    else { throw Refusal.unavailable }
    return (handles, steps)
  }

  // All geometry and authorization checks happen here before dispatch. A
  // failure therefore maps to a trusted pre-dispatch refusal, not an
  // uncertain write that would block later input.
  private func preparePixelOperation(
    _ call: MethodCall, target: String, check: @escaping () throws -> Void
  ) throws -> PixelPreflight {
    do {
      let p = call.params
      guard [.click, .mouseMove, .drag, .scroll].contains(call.kind) else {
        throw Refusal.forbidden
      }
      guard p["elementId"] == nil, !call.semanticHover,
        call.kind != .click || (p["windowId"] as? String) != nil
      else { throw Refusal.forbidden }
      try access.requireControl()
      try check()
      guard let observation = evidence.pixelObservation(target),
        observation.expires > .now,
        observation.revision["grantRevision"] == call.grant,
        observation.revision["controlEpoch"] == call.epoch,
        let rawWindow = p["windowId"] as? String,
        windowStore.internalID(for: rawWindow) == target || rawWindow == target
      else { throw SnapshotStale() }
      // Coordinate input is authorized by the delivered screenshot and the
      // live PixelObservation. An optional snapshotId from a state read is
      // not the screenshot identity; DSH-style coordinates carry only the
      // window and point and validate against the latest capture.
      let request = try PointerRequest(
        method: call.method, params: call.params, drag: dragTiming, resolvingWindowId: target)
      guard request.windowId == target else { throw WindowChanged() }
      let layer = try verifiedPixelWindow(observation)
      guard layer.id == observation.window else { throw WindowChanged() }
      let postAllowed = CGPreflightPostEventAccess()
      guard postAllowed, let acceptance = PrivateAcceptance.windowTargetedInput() else {
        throw Refusal.unavailable
      }
      let prepared = try preparePixelEvents(
        request, observation: observation, bounds: layer.bounds,
        acceptance: acceptance, postAllowed: postAllowed)
      var startPoint: CGPoint?
      var endPoint: CGPoint?
      var gesture: VisualGesture = .move
      if case .point(let x, let y) = request.start {
        let pixel = request.space == .pixel
        let point = try observation.geometry.pointer(
          x, y, pixel: pixel, revealed: observation.regions)
        startPoint = point
        if case .drag(_, let to) = request.operation, case .point(let tx, let ty) = to {
          endPoint = try observation.geometry.pointer(
            tx, ty, pixel: pixel, revealed: observation.regions)
        }
      }
      switch request.operation {
      case .move: gesture = .move
      case .scroll: gesture = .move
      case .click(let press): gesture = .click(count: press.count, hold: press.duration)
      case .drag(let press, _):
        if let end = endPoint {
          gesture = .drag(to: end, milliseconds: press.drag?.duration ?? press.duration)
        }
      }
      return PixelPreflight(
        observation: observation, request: request, layer: layer,
        handles: prepared.handles, steps: prepared.steps,
        startPoint: startPoint, endPoint: endPoint, gesture: gesture)
    } catch let error as Refusal {
      switch error {
      case .stale: throw WindowChanged()
      case .unavailable: throw WindowUnavailable()
      default: throw error
      }
    }
  }

  func operatePixelInput(
    _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant, target: String,
    check: @escaping () throws -> Void
  ) throws -> Object {
    let preflight = try preparePixelOperation(call, target: target, check: check)
    let system = call.params["useSystemInput"] as? Bool == true
    if system {
      guard call.kind == .mouseMove else { throw Refusal.forbidden }
      try InputAdmission.system.wait(until: min(deadline, .now + .seconds(1)),
        ready: { InputAdmission.system.ready }, check: check,
        pause: { Thread.sleep(forTimeInterval: 0.02) })
    }
    let observation = preflight.observation
    let layer = preflight.layer
    let handles = preflight.handles
    let steps = preflight.steps
    try access.windowActivity?.select(target)
    let activity = access.activity
    do {
      _ = try access.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
        func validate() throws {
          try Task.checkCancellation()
          try check()
          try access.checkDispatch(lease, epoch: call.epoch, action: call.operation,
            activity: activity)
          try Task.checkCancellation()
          guard .now < deadline else { throw Refusal.stale }
          _ = try verifiedPixelWindow(observation)
          guard observation.expires > .now else { throw Refusal.stale }
        }
        try validate()
        var pressed: (up: Int, button: PointerRequest.Button)?
        defer {
          if let pressed, handles.indices.contains(pressed.up) {
            _ = handles[pressed.up].post(postAllowed: CGPreflightPostEventAccess())
          }
        }
        for (index, step) in steps.enumerated() {
          try validate()
          switch step {
          case .move(let point) where system:
            guard let source = CGEventSource(stateID: .combinedSessionState) else {
              throw Refusal.unavailable
            }
            let event = try pixelMouseEvent(source, type: .mouseMoved, point: point,
              button: .left, flags: CGEventSource.flagsState(.combinedSessionState), clicks: 0)
            event.setIntegerValueField(.mouseEventNumber, value: 0)
            // Only the destination must be unobstructed. A panel covering a
            // different part of the window cannot receive this mouse move.
            let top = { VisualCoordinator.topWindow(at: point) }
            let hit = Thread.isMainThread ? top() : DispatchQueue.main.sync(execute: top)
            guard hit == Int(layer.id) else { throw WindowUnavailable() }
            try validate()
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == observation.pid,
              CGPreflightPostEventAccess() else { throw Refusal.forbidden }
            guard InputAdmission.system.ready else { throw InputYield() }
            event.post(tap: .cghidEventTap)
          case .move:
            guard handles[index].post(postAllowed: CGPreflightPostEventAccess()) else {
              throw Refusal.unavailable
            }
            Thread.sleep(forTimeInterval: 0.012)
          case .wheel:
            guard handles[index].post(postAllowed: CGPreflightPostEventAccess()) else {
              throw Refusal.unavailable
            }
            Thread.sleep(forTimeInterval: 0.03)
          case .down(_, let button, let duration):
            guard handles[index].post(postAllowed: CGPreflightPostEventAccess()) else {
              throw Refusal.unavailable
            }
            pressed = (index + 1, button)
            if duration > 0 { Thread.sleep(forTimeInterval: Double(duration) / 1000) }
          case .drag(_, let stepIndex, let steps, let duration):
            guard handles[index].post(postAllowed: CGPreflightPostEventAccess()) else {
              throw Refusal.unavailable
            }
            let interval = Double(duration) / Double(max(1, steps)) / 1000
            if interval > 0 { Thread.sleep(forTimeInterval: interval) }
            _ = stepIndex
          case .up(let count, _):
            guard handles[index].post(postAllowed: CGPreflightPostEventAccess()) else {
              throw Refusal.unavailable
            }
            pressed = nil
            if count < preflight.request.press?.count ?? 1 {
              Thread.sleep(forTimeInterval: Double(PointerRequest.Press.clickGap) / 1000)
            }
          }
        }
        try validate()
        access.windowActivity?.didDispatch(target)
        // The real pointer already provides feedback. Do not introduce a
        // tracking panel while AppKit is measuring tooltip dwell.
        if !system, let slot = VisualCoordinator.shared.slot(
          access, lease: lease, epoch: call.epoch, actionID: call.operation),
          let start = preflight.startPoint
        {
          let local = CGPoint(x: start.x - layer.bounds.minX, y: start.y - layer.bounds.minY)
          VisualCoordinator.shared.present(slot, window: layer.id, pid: observation.pid,
            at: local, gesture: preflight.gesture, activity: activity)
        }
        return true
      }
    } catch {
      if call.kind != .mouseMove { evidence.retire(target) }
      throw error
    }
    if call.kind != .mouseMove { evidence.retire(target) }
    switch call.kind {
    case .mouseMove:
      return ["dispatched": true, "hoverRoute": system ? "system-pointer" : "window-message",
        "systemPointerMoved": system]
    default:
      return ["dispatched": true]
    }
  }
}
