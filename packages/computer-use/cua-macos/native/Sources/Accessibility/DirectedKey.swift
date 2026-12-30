import AppKit
import MacPrivateAPI

private extension KeyEventStep {
  func event(source: CGEventSource, tag: Int64) throws -> CGEvent {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
    else { throw Refusal.unavailable }
    event.type = type
    event.flags = flags
    event.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
    event.setIntegerValueField(.eventSourceUserData, value: tag)
    return event
  }
}

extension KeyStroke {
  func events<Event>(make: (KeyEventStep) throws -> Event) rethrows -> (down: Event, up: Event) {
    try (make(.init(code: code, flags: flags, down: true, type: .keyDown)),
      make(.init(code: code, flags: flags, down: false, type: .keyUp)))
  }

  func events(tag: Int64 = .random(in: 1...Int64.max)) throws -> (down: CGEvent, up: CGEvent) {
    guard let source = CGEventSource(stateID: .privateState) else { throw Refusal.unavailable }
    return try events(source: source, tag: tag)
  }

  func events(source: CGEventSource, tag: Int64 = .random(in: 1...Int64.max)) throws -> (down: CGEvent, up: CGEvent) {
    try events { try $0.event(source: source, tag: tag) }
  }

  // Both the existing foreground sender and a verified flags route use
  // this boundary. A lost down acknowledgement still requires the original
  // up. No sleep, focus lookup or effect polling can intervene in the pair.
  static func send<Event>(_ pair: (down: Event, up: Event), in fence: SessionFence,
    owner: KeyGuardian.Owner, marker: ResumeMarker, alive: () -> Bool, ready: () -> Bool,
    down: (Event) -> Void, release: (Event) -> Bool
  ) -> KeyGuardian.Result {
    guard fence.pressMarker === marker else { return .refused }
    return fence.keys.tap(owner, marker: marker, alive: alive, ready: ready,
      down: { down(pair.down) }, release: { release(pair.up) })
  }

  // Resolve both halves before key-down. The public PID path is only for
  // systems without the SkyLight symbol. Never replay or escalate a refusal.
  func sendApplicationPair(
    _ pair: (down: CGEvent, up: CGEvent), to target: ProcessRef, server: WindowServerAPI,
    system: Bool = false, in fence: SessionFence, owner: KeyGuardian.Owner,
    marker: ResumeMarker, alive: () -> Bool
  ) throws -> KeyGuardian.Result {
    guard fence.pressMarker === marker else { return .refused }
    let events = [pair.down, pair.up]
    let prepared: [PreparedPIDEvent]?
    if system || server.availability.usePublicApplicationInput {
      prepared = nil
    } else {
      guard let handles = server.prepareProcess(events, pid: target.pid,
        accepted: .applicationInput(host: server.availability.host),
        postAllowed: CGPreflightPostEventAccess()),
        handles.count == 2 else { throw Refusal.unavailable }
      prepared = handles
    }
    func post(_ index: Int) -> Bool {
      guard CGPreflightPostEventAccess(), system || target.isCurrent else { return false }
      if let prepared { return prepared[index].post(postAllowed: true) }
      let event = events[index]
      event.timestamp = DispatchTime.now().uptimeNanoseconds
      if system {
        event.post(tap: .cghidEventTap)
      } else {
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(target.pid))
        event.postToPid(target.pid)
      }
      return true
    }
    return fence.keys.press(owner, marker: marker, alive: alive, ready: {
      desktopAvailable() && Permissions.accessibilityGranted && target.isCurrent
        && CGPreflightPostEventAccess()
        && (!system || (InputAdmission.system.ready &&
          NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid))
        && (try? KeyboardPlan.released(code)) != nil
    }) { _ in
      guard post(0) else { return .refused }
      Thread.sleep(forTimeInterval: 0.008)
      guard !CGEventSource.keyState(.hidSystemState, key: code), post(1),
        target.isCurrent, (try? KeyboardPlan.released(code)) != nil else { return .isolated }
      return .completed
    }
  }

  // Modifiers are flags on the pair. No separate modifier downs are posted.
  // Keep cleanup bound to the original process even if focus changes.
  func send(to target: ProcessRef, in fence: SessionFence, owner: KeyGuardian.Owner,
    marker: ResumeMarker, units: [UniChar]? = nil, alive: () -> Bool, ready: () -> Bool
  ) throws -> KeyGuardian.Result {
    let pair = try events()
    if let units { try UnicodeInsertion.encode(units, on: pair.down) }
    return Self.send(pair, in: fence, owner: owner, marker: marker, alive: alive, ready: {
      ready() && CGPreflightPostEventAccess()
        && (try? KeyboardPlan.released(code)) != nil && target.isCurrent
    }, down: { down in
      down.timestamp = DispatchTime.now().uptimeNanoseconds
      down.postToPid(target.pid)
    }, release: { up in
      guard CGPreflightPostEventAccess(), !CGEventSource.keyState(.hidSystemState, key: code),
        target.isCurrent else {
        InputDiagnostic.releaseFailure(.unsafeRelease)
        return false
      }
      up.timestamp = DispatchTime.now().uptimeNanoseconds
      up.postToPid(target.pid)
      guard target.isCurrent else {
        InputDiagnostic.releaseFailure(.targetChanged)
        return false
      }
      guard (try? KeyboardPlan.released(code)) != nil else {
        InputDiagnostic.releaseFailure(.keyStillHeld)
        return false
      }
      return true
    })
  }
}

extension KeyboardPlan {
  func send(
    _ el: ElementState, plan: InputContext, action: String, activity: Int,
    beforeSend: () throws -> Void
  ) throws -> KeyGuardian.Result {
    guard !Thread.isMainThread, let inputSource, let stroke, let value = el.value,
      let marker = plan.fence.pressMarker
    else { throw Refusal.forbidden }
    let control = el.control
    let process = control.window.owner
    let app = try process.validate()
    let owner = KeyGuardian.Owner(lease: plan.lease, action: action, epoch: plan.epoch)
    let live = {
      plan.deadline > .now && process.isCurrent && plan.fence.holding(owner, activity: activity)
    }
    func ready() -> Bool {
      desktopAvailable() && Permissions.accessibilityGranted && app.isActive
        && NSWorkspace.shared.frontmostApplication == app
        && control.node.read(kAXFocusedAttribute) as? Bool == true
        && (try? plan.observation.context.check(control.window)) != nil
        && (try? inputSource.requireSame(KeyboardSource.current(), for: shortcut)) != nil
    }
    // Posted events do not prove an edit. Poll the original target, never
    // replay the key if the editor updates asynchronously or focus changes.
    func readback() -> KeyGuardian.Result {
      let verified = PasteConsumption.wait(deadline: plan.deadline, live: {
        live() && app.isActive && NSWorkspace.shared.frontmostApplication == app
      }) {
        try demand(desktopAvailable() && Permissions.accessibilityGranted)
        try inputSource.requireSame(KeyboardSource.current(), for: shortcut)
        try plan.observation.window.check()
        if let effect { return try effect.verify(el, plan.observation) }
        guard let expected, let now = try? control.readEditor(expected: value, selection: expected)
        else { return false }
        return now.document == el.text?.document
      }
      if verified != .completed { plan.fence.takeover() }
      return verified
    }
    if let transport = control.window.keyboardTransport {
      // This request still requires the foreground editor. A transport
      // receipt cannot relax the approved scope or authorize another form.
      guard plan.mechanism == "SLEventPostToPid", let shortcut else { throw Refusal.forbidden }
      let chord: KeyChord
      switch shortcut {
      case .directed(let key): chord = key
      case .move(let right, let shift):
        chord = try KeyChord(right ? "ArrowRight" : "ArrowLeft", shift ? ["shift"] : [])
      default: throw Refusal.forbidden
      }
      func resolve(_ releasing: Bool) throws -> KeyEventRoute {
        if !releasing { try beforeSend() }
        let window = control.window
        let identity = plan.observation.window
        guard live(), !window.readOnly, window.numberIsCurrent,
          identity.window.binding == window.binding, identity.catalogID == identity.screenID,
          ready(), live() else { throw Refusal.stale }
        return try KeyEventRoute(window: plan.observation.target, binding: window.binding,
          screenID: identity.screenID, chord: chord, source: inputSource, stroke: stroke,
          availability: transport.server.availability, accepted: transport.accepted,
          postAllowed: CGPreflightPostEventAccess())
      }
      let route = try resolve(false)
      return try route.performPrepared(using: transport.server, accepted: transport.accepted,
        in: plan.fence, owner: owner, activity: activity, deadline: plan.deadline, check: resolve,
        canRelease: { target, _ in target == route.target && process.isCurrent },
        verifyEffect: { readback() == .completed })
    }
    guard plan.mechanism == "CGEventToPid" else { throw Refusal.forbidden }
    try beforeSend()
    let result = try stroke.send(to: process, in: plan.fence, owner: owner, marker: marker,
      alive: live, ready: ready)
    return result == .completed ? readback() : result
  }
}

extension Control {
  func readEditor(expected: String, selection: NSRange) throws -> TextContext {
    let now = ElementState(self)
    guard let text = now.text, let value = now.value, TextWrite.matches(value, expected),
      CFEqual(text.window, window.ax), CFEqual(text.focus, node),
      node.same(kAXWindowAttribute, window.ax), text.selection == selection
    else { throw Refusal.unconfirmed }
    return text
  }
}

extension KeyEventRoute {
  // Called only inside the original dispatch. The caller must independently
  // re-resolve the exact keyboard receiver and confirm release and effect.
  func performPrepared(
    using server: WindowServerAPI, accepted: PrivateAcceptance?,
    in fence: SessionFence, owner: KeyGuardian.Owner, activity: Int, deadline: ContinuousClock.Instant,
    check: (_ releasing: Bool) throws -> KeyEventRoute, canRelease: (Target, CGKeyCode) -> Bool,
    verifyEffect: () throws -> Bool
  ) throws -> KeyGuardian.Result {
    func current() -> Bool { ProcessRef.started(target.pid) == target.launched }
    func keyFree(_ code: CGKeyCode) -> Bool {
      !CGEventSource.keyState(.hidSystemState, key: code)
        && !CGEventSource.keyState(.combinedSessionState, key: code)
    }
    try Task.checkCancellation()
    guard !Thread.isMainThread, .now < deadline, let accepted, receiver != nil,
      let window = recipientWindow, fence.windowActivity?.isStale(window, activity: activity) == false,
      fence.pressMarker != nil,
      fence.holding(owner, activity: activity), current() else { return .refused }
    let press = try prepare(availability: server.availability, accepted: accepted,
      postAllowed: CGPreflightPostEventAccess(), keyFree: keyFree,
      delivery: { (event: PreparedPIDEvent) in event.delivery }
    ) { steps, pid, sample in
      guard let source = CGEventSource(stateID: .privateState) else { throw Refusal.unavailable }
      let tag = Int64.random(in: 1...Int64.max)
      let events = try steps.map { try $0.event(source: source, tag: tag) }
      return server.prepareProcess(events, pid: pid, accepted: accepted,
        postAllowed: CGPreflightPostEventAccess(), isolatedOwnedSample: sample)
    }
    return press.perform(in: fence, owner: owner, activity: activity, check: check,
      canRelease: canRelease, send: { _, pair in
        let step = pair.step
        // Revocation stops new downs. Cleanup retains its original PID, key,
        // owner check and permission even when ordinary input has stopped.
        let safe = step.down ? keyFree(step.code) : !CGEventSource.keyState(.hidSystemState, key: step.code)
        guard safe, current(),
          !step.down || (!Task.isCancelled && fence.holding(owner, activity: activity) && .now < deadline
            && fence.windowActivity?.isStale(window, activity: activity) == false),
          pair.event.post(postAllowed: CGPreflightPostEventAccess()) else { return .notSent }
        if !step.down && (!keyFree(step.code) || !current()) { return .unconfirmed }
        return .sent
      }, verifyEffect: { try current() && verifyEffect() && current() })
  }
}
