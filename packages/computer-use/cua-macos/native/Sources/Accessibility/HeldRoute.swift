import AppKit

// Retain only the verified hit for the next button-down. A new observation,
// lease, grant, user movement or peer write invalidates the handoff.
struct PointerHover {
  struct Scope: Equatable {
    let lease, target, snapshot: String
    let revision: [String: Int]
    let activity: Int
    let movement: UInt32
  }

  let scope: Scope
  let anchor: PointerPlan.Anchor

  static func scope(_ plan: InputContext) -> Scope {
    let obs = plan.observation
    return Scope(lease: plan.lease, target: obs.target, snapshot: obs.id,
      revision: obs.revision, activity: plan.activity,
      movement: CGEventSource.counterForEventType(.hidSystemState, eventType: .mouseMoved))
  }

  func check(_ plan: InputContext) throws {
    let obs = plan.observation
    guard scope == Self.scope(plan), obs.expires > .now,
      try obs.window.pointerWindow() == .single, obs.context.window == obs.window.window.ax,
      PointerPair.released else { throw Refusal.stale }
    try KeyboardPlan.released(nil)
    try obs.context.check(obs.window.window)
    if let inspection = obs.visual?.inspection {
      try inspection.verify(PixelInspection(obs.window, check: {}))
    }
    try anchor.check(obs, unchanged: true)
    guard scope == Self.scope(plan), plan.deadline > .now else { throw Refusal.stale }
  }
}

// A release retains the original recipient even if the window loses focus.
struct HeldRoute {
  private enum Receiver {
    case key(String)
    case button(PointerRequest.Button, PointerHover)
  }
  private let receiver: Receiver
  private let modifiers: [String]
  private let plan: InputContext

  init(input: HeldInputs.Input, hover: PointerHover?, plan: InputContext) throws {
    self.plan = plan
    let obs = plan.observation
    modifiers = try plan.fence.heldModifiers(target: obs.target)
    try demand(obs.submission == nil && !KeyboardPlan.sensitive(obs.window.title))
    switch input {
    case .key(let name):
      try demand(!obs.restrictedWrite)
      receiver = .key(name)
    case .button(let name):
      guard let button = PointerRequest.Button(rawValue: name), let hover,
        modifiers.isEmpty, !obs.restrictedWrite || (obs.elements.isEmpty && obs.visual?.inspection != nil)
      else { throw Refusal.stale }
      receiver = .button(button, hover)
    }
  }

  private func check() throws -> ElementState {
    let obs = plan.observation
    try obs.window.check()
    try obs.context.check(obs.window.window)
    guard obs.expires > .now, plan.deadline > .now, desktopAvailable(), CGPreflightPostEventAccess(),
      CGPreflightListenEventAccess(), try obs.window.window.owner.validate().isActive
    else { throw Refusal.stale }
    if case .button(_, let hover) = receiver {
      try hover.check(plan)
      return hover.anchor.element
    }
    guard case .key(let name) = receiver, obs.complete, obs.visual == nil,
      let focus = obs.context.focus, let el = obs.elements.first(where: { $0.control.node == focus }),
      el.text?.caret != nil, el.control.role == kAXTextAreaRole,
      focus.read(kAXFocusedAttribute) as? Bool == true,
      try WindowLayer.visibility(WindowLayer.current(), pid: obs.window.window.owner.pid,
        bounds: obs.window.rect) == .visible
    else { throw Refusal.forbidden }
    try obs.checkTreePath(el)
    try obs.checkDocumentEditor(el)
    guard let source = obs.inputSource else { throw Refusal.unavailable }
    let binding = try HeldKey(name, modifiers, layout: source.layout)
    _ = try KeyboardPlan(binding.chord.map { chord -> Shortcut in
      if chord.horizontalMove {
        return .move(right: name == "ArrowRight", shift: modifiers.contains("shift"))
      }
      return .directed(chord)
    }, el, obs)
    try KeyboardPlan.released(binding.stroke.code)
    return el
  }

  func arm(action: String) throws -> HeldInputs.Route {
    let observation = plan.observation
    let fence = plan.fence
    let el = try check()
    let owner = observation.window.window.owner
    let pair: PointerPair?
    let name: String?
    switch receiver {
    case .button(let button, let hover):
      pair = PointerPair(button: button, flags: 0, clicks: 1, start: hover.anchor.point, end: nil)
      name = nil
    case .key(let key):
      pair = nil
      name = key
    }
    let key = try name.map { name in
      guard let source = observation.inputSource else { throw Refusal.unavailable }
      return try HeldKey(name, modifiers, layout: source.layout)
    }
    let binding = KeyWatch.Binding(parent: getpid(), target: owner.pid, launched: owner.launched,
      tag: .random(in: 1...Int64.max), code: key?.stroke.code ?? 0,
      hold: KeyWatch.heldLimit, pointer: pair, key: name, modifiers: key == nil ? nil : modifiers)
    let watch = try KeyWatch(binding, child: fence.watchLauncher())
    do {
      try demand(try fence.heldModifiers(target: observation.target) == modifiers)
      _ = try check()
    } catch {
      watch.end()
      throw error
    }
    let window = observation.window.window
    let feedback = VisualCoordinator.shared
    let stream = pair.flatMap { _ in
      feedback.slot(fence, lease: plan.lease, epoch: plan.epoch, actionID: action)?
        .follow(observation, activity: plan.activity)
    }
    let press = KeyGuardian.Owner(lease: plan.lease, action: action, epoch: plan.epoch)
    return HeldInputs.Route(down: {
      // Do not query the held-input queue from its bounded posting worker.
      guard (try? self.check()) != nil, plan.deadline > .now,
        fence.holding(press, activity: plan.activity), watch.postHeld() else { return false }
      if let stream, let pair { feedback.post(stream, point: pair.start, event: .click(count: 1, holdMs: 0)) }
      return true
    }, alive: {
      guard watch.alive, NSWorkspace.shared.frontmostApplication?.processIdentifier == owner.pid,
        let focused = AXUIElementCreateApplication(owner.pid).read(kAXFocusedWindowAttribute),
        CFEqual(focused, window.ax) else { return false }
      return pair != nil || el.control.node.read(kAXFocusedAttribute) as? Bool == true
    }, heartbeat: watch.heartbeat, release: {
      let confirmed = watch.endHeld()
      if confirmed, let stream, let pair { feedback.post(stream, point: pair.start, event: .release) }
      return confirmed
    })
  }
}

extension SessionFence {
  func heldModifiers(target: String) throws -> [String] {
    let pressed = try held.inputs(target: target)
    let flags = ["meta", "ctrl", "alt", "shift"].filter { pressed.contains(.key($0)) }
    try demand(flags.count == pressed.count)
    return flags
  }
}
