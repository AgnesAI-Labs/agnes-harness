import AppKit

extension KeyStroke {
  func events(tag: Int64 = .random(in: 1...Int64.max)) throws -> (down: CGEvent, up: CGEvent) {
    guard let source = CGEventSource(stateID: .privateState),
      let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
      let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    else { throw Refusal.unavailable }
    for event in [down, up] {
      event.flags = flags
      event.setIntegerValueField(.eventSourceUserData, value: tag)
    }
    return (down, up)
  }

  // Modifiers are flags on the pair. No separate modifier downs are posted.
  // Keep cleanup bound to the original process even if focus changes.
  func send(to target: ProcessRef, in fence: SessionFence, owner: KeyGuardian.Owner,
    marker: ResumeMarker, units: [UniChar]? = nil, alive: () -> Bool, ready: () -> Bool
  ) throws -> KeyGuardian.Result {
    let (down, up) = try events()
    if let units { try UnicodeInsertion.encode(units, on: down) }
    return fence.keys.tap(owner, marker: marker, alive: alive, ready: {
      ready() && CGPreflightPostEventAccess()
        && (try? KeyboardPlan.released(code)) != nil && target.isCurrent
    }, down: {
      down.timestamp = DispatchTime.now().uptimeNanoseconds
      down.postToPid(target.pid)
    }, release: {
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
    let layout = try self.layout
    guard !Thread.isMainThread, let stroke, let value = el.value, let marker = plan.fence.pressMarker
    else { throw Refusal.forbidden }
    let control = el.control
    let process = control.window.owner
    let app = try process.validate()
    let owner = KeyGuardian.Owner(lease: plan.lease, action: action, epoch: plan.epoch)
    let live = {
      plan.deadline > .now && process.isCurrent && plan.fence.holding(owner, activity: activity)
    }
    try beforeSend()
    let result = try stroke.send(to: process, in: plan.fence, owner: owner, marker: marker,
      alive: live, ready: {
        desktopAvailable() && Permissions.probe().ready && app.isActive
          && NSWorkspace.shared.frontmostApplication == app
          && control.node.read(kAXFocusedAttribute) as? Bool == true
          && (try? plan.observation.context.check(control.window)) != nil
          && (try? KeyboardLayout.current()) == layout
      })
    guard result == .completed else { return result }
    // Posted events do not prove an edit. Poll the original target, never
    // replay the key if the editor updates asynchronously or focus changes.
    let verified = PasteConsumption.wait(deadline: plan.deadline, live: {
      live() && app.isActive && NSWorkspace.shared.frontmostApplication == app
    }) {
      try demand(desktopAvailable() && Permissions.probe().ready)
      try layout.requireSame(KeyboardLayout.current())
      try plan.observation.window.check()
      if let effect { return try effect.verify(el, plan.observation) }
      guard let expected, let now = try? control.readEditor(expected: value, selection: expected)
      else { return false }
      return now.document == el.text?.document
    }
    if verified != .completed { plan.fence.takeover() }
    return verified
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

// Construction only. The selected transport and its receipt must be
// supplied by the admitted caller. No public or private poster is implied.
extension DirectedKeyPress where Event == CGEvent {
  convenience init(_ route: KeyEventRoute) throws {
    guard let source = CGEventSource(stateID: .privateState) else { throw Refusal.unavailable }
    let tag = Int64.random(in: 1...Int64.max)
    try self.init(route) { step in
      guard let event = CGEvent(keyboardEventSource: source, virtualKey: step.code, keyDown: step.down)
      else { throw Refusal.unavailable }
      event.type = step.type
      event.flags = step.flags
      event.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
      event.setIntegerValueField(.eventSourceUserData, value: tag)
      return event
    }
  }
}
