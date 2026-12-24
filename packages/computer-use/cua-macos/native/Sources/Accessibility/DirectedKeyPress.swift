import AppKit
import MacPrivateAPI

// A keyboard receipt must cover the selected form, exact recipient and
// effective chord. A window-pointer receipt says nothing about keyboard focus.
struct KeyEventRoute: Equatable {
  struct Target: Equatable {
    let pid: pid_t
    let launched: UInt64
    let window: String?
  }
  enum Form { case flags, sequence }

  let target: Target
  let delivery: PrivateAvailability.Delivery
  let form: Form
  let chord: KeyChord
  let held: [String]
  let layout: KeyboardLayout?
  private let host: PrivateAPIHost

  init(target: Target, chord: KeyChord, held: [String], layout: KeyboardLayout?, form: Form,
    availability: PrivateAvailability, acceptance: PrivateAcceptance?, postAllowed: Bool,
    isolatedOwnedSample: Bool = false, inputSourceSafe: Bool, verifiedReceiver: (Self) -> Target?
  ) throws {
    // Both scopes use process transport. Never infer a focused keyboard
    // receiver from local-point or integer-field support.
    guard target.pid > 1, target.launched > 0, inputSourceSafe,
      let delivery = availability.delivery(acceptance, window: false, postAllowed: postAllowed,
        isolatedOwnedSample: isolatedOwnedSample)
    else { throw Refusal.unavailable }
    let effective = try KeyChord(chord.key, held + chord.modifiers)
    if let window = target.window {
      guard !window.isEmpty, effective.directed else { throw Refusal.forbidden }
    } else {
      guard effective.route == .creation, held.isEmpty else { throw Refusal.forbidden }
    }
    guard !effective.requiresLayout || layout != nil else { throw Refusal.unavailable }
    self.target = target
    self.delivery = delivery
    self.form = form
    self.chord = effective
    self.held = held
    self.layout = layout
    host = availability.host
    guard verifiedReceiver(self) == target else { throw Refusal.unavailable }
  }
}

struct KeyEventStep: Equatable {
  let code: CGKeyCode
  let flags: CGEventFlags
  let down: Bool
  let type: CGEventType
}

// One admitted operation. Construct both directions before claiming the
// guardian, including the exact prior flags for each owned modifier.
final class DirectedKeyPress<Event> {
  private let route: KeyEventRoute
  private let pairs: [(code: CGKeyCode, down: Event, up: Event)]
  private let lock = NSLock()
  private var consumed = false

  init(_ route: KeyEventRoute, make: (KeyEventStep) throws -> Event) throws {
    self.route = route
    func layout() throws -> KeyboardLayout {
      guard let layout = route.layout else { throw Refusal.unavailable }
      return layout
    }
    let stroke = try route.chord.resolve(layout())
    var pending = [(CGKeyCode, Event, Event)]()
    if route.form == .sequence {
      var prior = route.held
      for name in route.chord.modifiers where !route.held.contains(name) {
        let modifier = try HeldKey(name, prior, layout: layout())
        let code = modifier.stroke.code
        pending.append((code,
          try make(.init(code: code, flags: modifier.stroke.flags, down: true, type: .flagsChanged)),
          try make(.init(code: code, flags: modifier.prior, down: false, type: .flagsChanged))))
        prior.append(name)
      }
    }
    let pair = try stroke.events(make: make)
    pending.append((stroke.code, pair.down, pair.up))
    pairs = pending
  }

  // Keep the durable marker armed across all pairs and their cleanup.
  // The outer dispatch owns the lease. The caller supplies a fresh route
  // (including current focus and release ownership), never a fallback.
  func perform(in fence: SessionFence, owner: KeyGuardian.Owner, activity: Int,
    check: () throws -> KeyEventRoute, pause: () -> Void = { Thread.sleep(forTimeInterval: 0.008) },
    canRelease: (KeyEventRoute.Target, CGKeyCode) -> Bool,
    send: (KeyEventRoute, Event) -> Bool, verifyEffect: () throws -> Bool
  ) -> KeyGuardian.Result {
    guard let marker = fence.pressMarker else { return .refused }
    func live() -> Bool { fence.holding(owner, activity: activity) }
    func revalidate() throws -> KeyEventRoute {
      try Task.checkCancellation()
      let current = try check()
      // Only this connection's already registered modifiers may be
      // borrowed. An app command has no window from which to borrow keys.
      if let window = route.target.window {
        guard fence.windowActivity?.isStale(window) == false,
          try fence.heldModifiers(target: window) == route.held else { throw Refusal.stale }
      } else {
        guard try fence.held.inputs(target: "").isEmpty else { throw Refusal.stale }
      }
      try fence.checkDispatch(owner.lease, epoch: owner.epoch, action: owner.action, activity: activity)
      try Task.checkCancellation()
      return current
    }
    let receipt: KeyGuardian.Result
    switch route.form {
    case .flags:
      guard claim(), pairs.count == 1, let pair = pairs.first else { return .refused }
      // Rebuild the selected route once at the last pre-send check. Tab
      // can legitimately change the receiver, so only verifyEffect may
      // decide whether its postcondition holds after release.
      var acknowledged = false
      receipt = KeyStroke.send((pair.down, pair.up), in: fence, owner: owner, marker: marker,
        alive: live, ready: { (try? revalidate()) == route },
        down: { acknowledged = send(route, $0) }, release: {
          canRelease(route.target, pair.code) && send(route, $0)
        })
      if receipt == .completed && !acknowledged { return .interrupted }
    case .sequence:
      receipt = fence.keys.press(owner, marker: marker, alive: live) { active in
        run(check: {
          guard active() else { throw CancellationError() }
          let current = try revalidate()
          guard active() else { throw CancellationError() }
          return current
        }, pause: pause, canRelease: canRelease, send: send)
      }
    }
    guard receipt == .completed else { return receipt }
    guard (try? verifyEffect()) == true, live(), !Task.isCancelled else { return .interrupted }
    return .completed
  }

  private func claim() -> Bool {
    lock.withLock {
      guard !consumed else { return false }
      consumed = true
      return true
    }
  }

  // A failed down acknowledgement can still mean delivery. Never retry it.
  // The adapter must check the original process and safe release even when
  // ordinary input is no longer permitted. A lost up isolates the guardian.
  func run(check: () throws -> KeyEventRoute, pause: () -> Void,
    canRelease: (KeyEventRoute.Target, CGKeyCode) -> Bool, send: (KeyEventRoute, Event) -> Bool
  ) -> KeyGuardian.Result {
    guard route.form == .sequence, claim() else { return .refused }
    var pressed = 0
    var interrupted = false
    var isolated = false
    for pair in pairs {
      if pressed > 0 { pause() }
      guard (try? check()) == route else {
        interrupted = true
        break
      }
      pressed += 1
      guard send(route, pair.down) else {
        interrupted = true
        break
      }
    }
    guard pressed > 0 else { return .refused }
    for pair in pairs.prefix(pressed).reversed() {
      if !interrupted && !isolated {
        pause()
        if (try? check()) != route { interrupted = true }
      }
      if !canRelease(route.target, pair.code) || !send(route, pair.up) { isolated = true }
    }
    if isolated { return .isolated }
    guard !interrupted, (try? check()) == route else { return .interrupted }
    return .completed
  }
}
