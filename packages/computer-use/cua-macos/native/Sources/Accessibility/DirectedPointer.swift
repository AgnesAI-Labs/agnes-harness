import AppKit

extension InputDispatch {
  func move(_ hover: AXHover<AXUIElement>, authorized: Bool) throws -> Object {
    let scope = AXHoverScope(lease: lease, target: observation.target, snapshot: observation.id,
      revision: observation.revision, activity: activity)
    do {
      let request = try PointerRequest(
        method: call.method, params: call.params,
        resolvingWindowId: call.params["windowId"] == nil ? nil : observation.target)
      try scope.admit(request, grant: call.grant, epoch: call.epoch,
        authorized: authorized && !call.sample && !call.history && !observation.requiresCreatedEditor
          && !observation.window.window.readOnly,
        held: try !access.held.inputs(target: scope.target).isEmpty)
      let budget = AXReadBudget(recoveryCalls: observation.limit, deadline: deadline, check: check)
      let target = AXHoverTarget(request: request, observation: observation, budget: budget)
      return try access.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
        var attempted = false
        defer { if attempted { access.windowActivity?.didDispatch(scope.target) } }
        let result = try hover.move(in: scope, path: target.path, inspect: target.inspect,
          validate: target.validate, check: {
            guard desktopAvailable(), Permissions.accessibilityGranted, PointerPair.released,
              try access.held.inputs(target: scope.target).isEmpty else { throw Refusal.forbidden }
            try KeyboardPlan.released(nil)
            try beforeSend()
            guard .now < deadline else { throw Refusal.stale }
          }, perform: { node, name in
            attempted = true
            return try node.sendAXAction(name) == .success
          })
        switch request.start {
        case .element(let id):
          if let box = observation.element(for: id)?.frame, !box.isEmpty,
            observation.window.rect.contains(box)
          {
            presentMove(at: CGPoint(x: box.midX, y: box.midY))
          }
        case .point(let x, let y):
          let frame = observation.visual
          let geometry = frame?.geometry ?? FrameGeometry(bounds: observation.window.rect, width: 0, height: 0)
          if let point = try? geometry.pointer(x, y, pixel: request.pixel, revealed: frame?.regions ?? []) {
            presentMove(at: point)
          }
        }
        return result
      }
    } catch {
      hover.clear(scope.target)
      throw error
    }
  }
}

extension PointerRequest {
  func singleEvent(at point: CGPoint, primer: Bool = false) throws -> CGEvent {
    let source = CGEventSource(stateID: .privateState)
    guard let source else { throw Refusal.unavailable }
    let event: CGEvent?
    if primer {
      guard case .scroll = operation else { throw Refusal.forbidden }
    }
    switch primer ? .move : operation {
    case .scroll(let dx, let dy):
      event = CGEvent(
        scrollWheelEvent2Source: source, units: .line, wheelCount: 2,
        wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)
    case .move:
      event = CGEvent(
        mouseEventSource: source, mouseType: .mouseMoved,
        mouseCursorPosition: point, mouseButton: .left)
    case .click, .drag: throw Refusal.forbidden
    }
    guard let event else { throw Refusal.unavailable }
    event.location = point
    event.flags = []
    return event
  }
}

// Tag each event before preparing the route. A receipt belongs only to
// that event. Losing the first one must stop the rest of the sequence.
struct PointerTracking {
  let events: [CGEvent]
  private let deliveries: [PointerDelivery]

  init(_ request: PointerRequest, at point: CGPoint, target: PointerDelivery.Target? = nil) throws {
    let event = try request.singleEvent(at: point)
    if case .scroll = request.operation {
      events = [try request.singleEvent(at: point, primer: true), event]
    } else {
      events = [event]
    }
    deliveries = events.map { PointerDelivery($0, target: target) }
  }

  func send(_ deliver: (PointerDelivery, Int, () -> Void) throws -> Bool) -> KeyGuardian.Result {
    var sent = false
    do {
      for index in events.indices {
        var posted = false
        let received = try deliver(deliveries[index], index) {
          posted = true
          sent = true
        }
        guard posted && received else { return sent ? .interrupted : .refused }
      }
      return .completed
    } catch { return sent ? .interrupted : .refused }
  }
}

// A second down is relative to the first down's system deadline and to the
// first release receipt. Only the latter starts the quiet gap.
struct PointerPressSequence {
  let press: PointerRequest.Press
  let interval: TimeInterval

  func permitsDown(first: DispatchTime?, now: DispatchTime, current: TimeInterval) -> Bool {
    press.permitsTiming(interval: interval, first: first, now: now)
      && press.permitsTiming(interval: current, first: first, now: now)
  }

  func run<Watch>(_ watches: [Watch],
    now: () -> DispatchTime = { .now() }, pause: () -> Void = { usleep(4_000) },
    active: () -> Bool, ready: (Watch) -> Bool, beforeSend: (Bool) throws -> Void,
    perform: (Watch, DispatchTime?) -> (KeyGuardian.Result, DispatchTime?)
  ) -> KeyGuardian.Result {
    guard watches.count == press.count, press.permitsTiming(interval: interval) else { return .refused }
    var first: DispatchTime?
    for index in watches.indices {
      if let first {
        let gap = now() + .milliseconds(PointerRequest.Press.clickGap)
        guard gap < first + interval else { return .interrupted }
        while now() < gap {
          guard active() else { return .interrupted }
          pause()
        }
      }
      let stopped: KeyGuardian.Result = first == nil ? .refused : .interrupted
      guard active(), (try? beforeSend(first == nil)) != nil,
        watches[index...].allSatisfy(ready), active(),
        press.permitsTiming(interval: interval, first: first, now: now())
      else { return stopped }
      let (result, down) = perform(watches[index], first)
      if result == .refused { return stopped }
      guard result == .completed else { return result }
      guard let down, down <= now(), active() else { return .interrupted }
      first = down
    }
    return .completed
  }
}

extension PointerPlan {
  private var directedTracking: Bool {
    input.press == nil && !receiver.usesAX && observation.window.window.routesTrackingByWindow
  }

  var mechanism: String {
    if receiver.usesAX { return kAXPressAction }
    return directedTracking || pressWindow != nil ? "SLEventPostToPid" : "CGEventToPid"
  }

  func send(
    _ plan: InputContext, action: String,
    beforeSend: () throws -> Void
  )
    -> KeyGuardian.Result
  {
    guard plan.mechanism == mechanism,
      !Thread.isMainThread, let marker = plan.fence.pressMarker,
      let cursor = CGEvent(source: nil)?.location
    else { return .refused }
    let process = observation.window.window.owner
    let feedback = VisualCoordinator.shared
    let slot = feedback.slot(plan.fence, lease: plan.lease, epoch: plan.epoch, actionID: action)
    let owner = KeyGuardian.Owner(lease: plan.lease, action: action, epoch: plan.epoch)
    let activity = plan.activity
    let stream = slot?.follow(observation, activity: activity)
    var delivered = false
    defer {
      if let slot, !delivered { feedback.clear(slot) }
    }
    let live = { [self] in
      guard !Task.isCancelled, plan.fence.holding(owner, activity: activity) else { return false }
      guard CGEvent(source: nil)?.location == cursor, PointerPair.released,
        (try? KeyboardPlan.released(nil)) != nil
      else {
        plan.fence.takeover()
        return false
      }
      return desktopAvailable() && Permissions.accessibilityGranted
        && CGPreflightPostEventAccess() && CGPreflightListenEventAccess()
        && process.isCurrent && plan.deadline > .now
        && NSWorkspace.shared.frontmostApplication?.processIdentifier == process.pid
        && observation.window.window.ax.bounds == observation.window.rect
        && (try? observation.context.check(observation.window.window)) != nil
        && plan.fence.holding(owner, activity: activity)
    }
    func revalidate(first: Bool = true) throws {
      try checkBeforeSend(first: first)
      try beforeSend()
    }
    var sent = false
    do {
      if receiver.usesAX {
        guard Self.pressable(start.element), let command = start.element.catalog.command
        else { return .refused }
        let confirmed = try start.element.executeCommand(command) {
          try revalidate()
          try demand(live())
          sent = true
        }
        guard confirmed else { return .interrupted }
        delivered = true
        if let stream, let box = start.element.frame, observation.window.rect.contains(box) {
          feedback.post(stream, point: CGPoint(x: box.midX, y: box.midY), event: .click(count: 1, holdMs: 0))
        }
      } else if let press = input.press {
        let identity = observation.window
        let target = try PointerDelivery.Target.resolve(identity.window.binding,
          screen: identity.screenID, catalog: identity.catalogID, directed: pressWindow != nil)
        let foreground = PointerWindow(number: target.window, bounds: identity.rect)
        guard pressWindow == nil || pressWindow == foreground else { return .refused }
        let interval = press.count == 2 ? NSEvent.doubleClickInterval : 0
        guard press.permitsTiming(interval: interval),
          .now + .milliseconds(press.minimumTime) < plan.deadline else { return .refused }
        // Arm both watchers before the first click. There is no recovery
        // click on an ambiguous down, receipt, or changed target.
        var watches = [KeyWatch]()
        defer { for watch in watches { watch.end() } }
        for index in 1...press.count {
          let pair = PointerPair(
            button: press.button, flags: press.flags.rawValue, clicks: index,
            start: start.point, end: end?.point, drag: press.drag, window: pressWindow,
            foreground: pressWindow == nil ? foreground : nil)
          guard pair.acceptsAtomicHold(press.duration) else { return .refused }
          let config = KeyWatch.Binding(
            parent: getpid(), target: process.pid, launched: process.launched,
            tag: .random(in: 1...Int64.max), code: 0, hold: press.duration,
            pointer: pair)
          watches.append(try KeyWatch(config, child: plan.fence.watchLauncher()))
        }
        let sequence = PointerPressSequence(press: press, interval: interval)
        let outcome = sequence.run(watches, active: {
          !Task.isCancelled && plan.fence.holding(owner, activity: activity) && .now < plan.deadline
        }, ready: { $0.ready }, beforeSend: revalidate) { watch, prior in
          let remaining = prior == nil ? press.minimumTime : press.duration
          guard .now + .milliseconds(remaining) < plan.deadline, live() else { return (.refused, nil) }
          let pending = prior == nil ? watches : [watch]
          let motion = PointerMotion(from: start.point, to: end?.point, drag: press.drag)
          let result = plan.fence.keys.gesture(
            owner, hold: press.duration, marker: marker, dragging: end != nil,
            alive: live,
            ready: {
              // Arming the durable press marker and scheduling a worker can
              // outlive the previous hit test. Recheck before authorizing down.
              (try? self.checkBeforeSend(first: prior == nil)) != nil && pending.allSatisfy { $0.ready }
                && press.permitsTiming(interval: interval, first: prior)
            },
            down: {
              let current = press.count == 2 ? NSEvent.doubleClickInterval : interval
              let authorized = plan.fence.holding(owner, activity: activity)
              motion.began = try watch.postPointer { now in
                authorized && sequence.permitsDown(first: prior, now: now, current: current)
                  && .now + .milliseconds(remaining) < plan.deadline
              }
              // Position only. A down alone is never click evidence.
              if let stream, prior == nil {
                if let destination = end?.point {
                  feedback.post(stream, point: self.start.point,
                    event: .drag(to: destination, durationMs: press.drag?.duration ?? 400))
                } else {
                  feedback.post(stream, point: self.start.point,
                    event: .click(count: press.count, holdMs: press.extended ? press.duration : 0))
                }
              }
            },
            heartbeat: {
              let pulse = motion.advance { point, current in
                watch.drag(to: point) {
                  current() && (try? self.checkDragPoint(point, live: live)) != nil && current()
                }
              }
              switch pulse {
              case .moved:
                break
              case .waiting: watch.heartbeat()
              case .interrupted: plan.fence.keys.cancel(action)
              }
            }, endHold: watch.end,
            release: {
              motion.ack = watch.pointerAck()
              return motion.ack != .isolated
            })
          guard result == .completed else { return (result, nil) }
          guard motion.complete, motion.ack == .completed else { return (.interrupted, nil) }
          return (.completed, motion.began)
        }
        guard outcome == .completed else { return outcome }
        sent = true
        delivered = true
      } else {
        let identity = observation.window
        let window = identity.window
        let target = try PointerDelivery.Target.resolve(window.binding,
          screen: identity.screenID, catalog: identity.catalogID, directed: directedTracking)
        let tracking = try PointerTracking(input, at: start.point, target: target)
        // Prepare both copies before the first post. Once selected, this
        // route cannot fall back to a process-only event.
        let prepared = directedTracking
          ? try window.prepareTracking(tracking.events, window: target.window, bounds: identity.rect) : nil
        let outcome = tracking.send { delivery, index, markSent in
          // Let the receiver establish its tracking area. Recheck the hit,
          // scroll positions and authority after the move receipt.
          if index > 0 { usleep(12_000) }
          return try delivery.receive(process.pid) {
            try revalidate()
            try demand(live())
            if let prepared {
              guard window.numberIsCurrent, prepared[index].post(postAllowed: CGPreflightPostEventAccess())
              else { throw Refusal.unavailable }
              markSent()
              return
            }
            let event = tracking.events[index]
            markSent()
            event.timestamp = DispatchTime.now().uptimeNanoseconds
            event.postToPid(process.pid)
          }
        }
        guard outcome == .completed else { return outcome }
        sent = true
        delivered = true
        if let stream { feedback.post(stream, point: start.point, event: .move) }
      }
      guard live(), try verified(delivered: delivered), live() else { return .interrupted }
      return .completed
    } catch { return sent ? .interrupted : .refused }
  }
}

// Only the posting worker mutates the path. The guardian's condition
// publishes its final state and the selected watcher acknowledges the end.
final class PointerMotion {
  enum Pulse: Equatable { case waiting, moved(CGPoint), interrupted }

  private let path: PointerDragPath?
  private var step = 0
  private var stopped: Bool
  var began = DispatchTime.now()
  var ack = KeyGuardian.Result.refused

  init(from: CGPoint, to: CGPoint?, drag: PointerRequest.DragTiming?) {
    path = PointerDragPath(from: from, to: to, drag: drag)
    stopped = (to != nil || drag != nil) && path == nil
  }

  var complete: Bool { !stopped && step == (path?.steps ?? 0) }

  func advance(now: @escaping () -> DispatchTime = { .now() },
    send: (CGPoint, () -> Bool) -> Bool
  ) -> Pulse {
    guard let point = next(now: now()), let path else { return stopped ? .interrupted : .waiting }
    // The down acknowledgement, hit test and authority check can consume
    // the rest of this interval. Check again at the final send boundary.
    let deadline = path.boundary(step, from: began)
    guard send(point, { now() < deadline }) else {
      stopped = true
      return .interrupted
    }
    return .moved(point)
  }

  func next(now: DispatchTime = .now()) -> CGPoint? {
    guard !stopped, let path, step < path.steps,
      now >= path.boundary(step, from: began) else { return nil }
    // Never skip an unverified point or send a burst to catch up.
    guard now < path.boundary(step + 1, from: began) else {
      stopped = true
      return nil
    }
    step += 1
    return path.point(step)
  }
}

// One PID-local, listen-only delivery acknowledgement. A matching event
// cannot by itself prove a tooltip appeared or a scroll changed content.
final class PointerDelivery {
  struct Target {
    let pid: pid_t
    let window: CGWindowID

    // The foreground route can lack a private AX mapping. It still has
    // to bind every receipt to the original catalog and screen window.
    static func resolve<Node>(_ binding: AXWindowBinding<Node>, screen: CGWindowID?,
      catalog: CGWindowID?, directed: Bool) throws -> Self {
      guard binding.pid > 1, binding.launched > 0, let screen, screen != kCGNullWindowID,
        catalog == screen, binding.number == nil || binding.number == screen
      else { throw Refusal.stale }
      return Self(pid: binding.pid, window: directed ? try binding.trackingNumber(screen) : screen)
    }

    func matches(pid: Int64, under: Int64, handler: Int64) -> Bool {
      self.pid > 1 && window != kCGNullWindowID && pid == Int64(self.pid)
        && under == Int64(window) && handler == Int64(window)
    }
  }
  private let target: Target?
  private let tag = Int64.random(in: 1...Int64.max)
  private let type: CGEventType
  private let point: CGPoint
  private let dx, dy: Int64
  private var matches = 0
  private var failed = false
  private let ack = DispatchSemaphore(value: 0)

  init(_ event: CGEvent, target: Target? = nil) {
    self.target = target
    type = event.type
    point = event.location
    dx = event.getIntegerValueField(.scrollWheelEventDeltaAxis2)
    dy = event.getIntegerValueField(.scrollWheelEventDeltaAxis1)
    event.setIntegerValueField(.eventSourceUserData, value: tag)
  }

  func observe(_ kind: CGEventType, _ event: CGEvent) {
    if kind == .tapDisabledByTimeout || kind == .tapDisabledByUserInput {
      failed = true
      ack.signal()
      return
    }
    guard event.getIntegerValueField(.eventSourceUserData) == tag else { return }
    let matchesWindow = target?.matches(pid: event.getIntegerValueField(.eventTargetUnixProcessID),
      under: event.getIntegerValueField(.mouseEventWindowUnderMousePointer),
      handler: event.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent)) ?? true
    if matchesWindow, event.getIntegerValueField(.eventSourceUnixProcessID) == getpid(),
      kind == type, event.type == type, event.location == point, event.flags.isEmpty,
      type != .scrollWheel
        || (event.getIntegerValueField(.scrollWheelEventDeltaAxis2) == dx
          && event.getIntegerValueField(.scrollWheelEventDeltaAxis1) == dy)
    {
      matches += 1
    } else {
      failed = true
    }
    ack.signal()
  }

  var delivered: Bool { !failed && matches == 1 }

  func receive(_ pid: pid_t, post: () throws -> Void) throws -> Bool {
    guard let target, target.pid == pid, pid > 1, target.window != kCGNullWindowID,
      !Thread.isMainThread,
      let port = CGEvent.tapCreateForPid(
        pid: pid, place: .tailAppendEventTap, options: .listenOnly,
        eventsOfInterest: 1 << type.rawValue,
        callback: { _, kind, event, context in
          if let context {
            Unmanaged<PointerDelivery>.fromOpaque(context).takeUnretainedValue().observe(
              kind, event)
          }
          return Unmanaged.passUnretained(event)
        }, userInfo: Unmanaged.passUnretained(self).toOpaque()),
      let source = CFMachPortCreateRunLoopSource(nil, port, 0)
    else { throw Refusal.unavailable }
    DispatchQueue.main.sync { CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes) }
    defer { DispatchQueue.main.sync { CFMachPortInvalidate(port) } }
    guard CGEvent.tapIsEnabled(tap: port) else { throw Refusal.unavailable }
    try post()
    guard ack.wait(timeout: .now() + .milliseconds(250)) == .success else { return false }
    return DispatchQueue.main.sync { self.delivered }
  }
}
