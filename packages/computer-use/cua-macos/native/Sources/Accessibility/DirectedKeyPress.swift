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
  typealias Form = PrivateAcceptance.KeyForm

  let target: Target
  let delivery: PrivateAvailability.Delivery
  let form: Form
  let chord: KeyChord
  let held: [String]
  let layout: KeyboardLayout?
  private let host: PrivateAPIHost
  private let isolatedOwnedSample: Bool
  private(set) var receiver: PrivateAcceptance.Stroke?

  // Receipt numbers can be recycled. Always bind the AX object and source
  // identity. Only character-based chords also bind the layout above.
  private var originalWindow: AnyHashable?
  private var inputSource: KeyboardSource.Identity?
  private var applicationWindow: String?
  var recipientWindow: String? { target.window ?? applicationWindow }

  init<Element: Hashable>(window: String, binding: AXWindowBinding<Element>, screenID: CGWindowID?,
    chord: KeyChord, source: KeyboardSource, stroke: KeyStroke,
    availability: PrivateAvailability, accepted: PrivateAcceptance, postAllowed: Bool,
    approvedCreation: ((PrivateAcceptance.Stroke, Form) throws -> Bool)? = nil
  ) throws {
    let number = try binding.trackingNumber(screenID)
    guard try chord.resolve(source.layout) == stroke else { throw Refusal.stale }
    let receipt = PrivateAcceptance.Stroke(pid: binding.pid, launched: binding.launched,
      window: number, key: chord.limit, code: stroke.code, flags: stroke.flags.rawValue)
    guard let form = availability.keyboard(accepted, receipt, postAllowed: postAllowed)
    else { throw Refusal.unavailable }
    guard !window.isEmpty else { throw Refusal.forbidden }
    if let approvedCreation {
      guard chord.route == .creation, try approvedCreation(receipt, form) else { throw Refusal.forbidden }
    }
    let target = Target(pid: binding.pid, launched: binding.launched,
      window: approvedCreation == nil ? window : nil)
    try self.init(target: target, chord: chord, held: [],
      layout: chord.requiresLayout ? try source.layout : nil, form: form,
      availability: availability, acceptance: accepted, postAllowed: postAllowed, inputSourceSafe: true,
      verifiedReceiver: { $0.chord == chord && $0.form == form ? target : nil })
    receiver = receipt
    originalWindow = AnyHashable(binding.element)
    inputSource = source.identity
    if approvedCreation != nil { applicationWindow = window }
  }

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
    self.isolatedOwnedSample = isolatedOwnedSample
    guard verifiedReceiver(self) == target else { throw Refusal.unavailable }
  }

  // Bind one distinct handle per step, including all emergency releases.
  // The adapter must prepare the entire group through the selected PID route.
  func prepare<Handle: AnyObject>(
    availability: PrivateAvailability, accepted: PrivateAcceptance?, postAllowed: Bool,
    keyFree: (CGKeyCode) -> Bool,
    delivery transport: (Handle) -> PrivateAvailability.Delivery,
    batch: ([KeyEventStep], pid_t, Bool) throws -> [Handle]?
  ) throws -> DirectedKeyPress<(step: KeyEventStep, event: Handle)> {
    guard availability.host == host,
      availability.delivery(accepted, window: false, postAllowed: postAllowed,
        isolatedOwnedSample: isolatedOwnedSample) == delivery else { throw Refusal.unavailable }
    if let receiver {
      guard availability.keyboard(accepted, receiver, postAllowed: postAllowed) == form
      else { throw Refusal.unavailable }
    }
    return try DirectedKeyPress(preparing: self) { steps in
      guard steps.allSatisfy({ !$0.down || keyFree($0.code) }),
        let handles = try batch(steps, target.pid, isolatedOwnedSample),
        handles.count == steps.count, Set(handles.map(ObjectIdentifier.init)).count == steps.count,
        handles.allSatisfy({ transport($0) == delivery }) else { throw Refusal.unavailable }
      return zip(steps, handles).map { (step: $0, event: $1) }
    }
  }
}

struct KeyEventStep: Equatable {
  let code: CGKeyCode
  let flags: CGEventFlags
  let down: Bool
  let type: CGEventType
}

// A refused one-shot handle has not posted anything. A lost acknowledgement
// may still own a down and needs its matching release.
enum KeyEventAttempt { case notSent, sent, unconfirmed }

// One admitted operation. Construct both directions before claiming the
// guardian, including the exact prior flags for each owned modifier.
final class DirectedKeyPress<Event> {
  private let route: KeyEventRoute
  private let pairs: [(code: CGKeyCode, down: Event, up: Event)]
  private let lock = NSLock()
  private var consumed = false

  convenience init(_ route: KeyEventRoute, make: (KeyEventStep) throws -> Event) throws {
    try self.init(preparing: route) { try $0.map(make) }
  }

  fileprivate init(preparing route: KeyEventRoute, batch: ([KeyEventStep]) throws -> [Event]) throws {
    self.route = route
    func layout() throws -> KeyboardLayout {
      guard let layout = route.layout else { throw Refusal.unavailable }
      return layout
    }
    let stroke = try route.chord.resolve(layout())
    var pending = [(down: KeyEventStep, up: KeyEventStep)]()
    if route.form == .sequence {
      var prior = route.held
      for name in route.chord.modifiers where !route.held.contains(name) {
        let modifier = try HeldKey(name, prior, layout: layout())
        let code = modifier.stroke.code
        pending.append((
          .init(code: code, flags: modifier.stroke.flags, down: true, type: .flagsChanged),
          .init(code: code, flags: modifier.prior, down: false, type: .flagsChanged)))
        prior.append(name)
      }
    }
    pending.append(stroke.events { $0 })
    let steps = pending.map(\.down) + pending.reversed().map(\.up)
    let prepared = try batch(steps)
    guard prepared.count == steps.count else { throw Refusal.unavailable }
    pairs = pending.indices.map { (pending[$0].down.code, prepared[$0], prepared[steps.count - 1 - $0]) }
  }

  // Keep the durable marker armed across all pairs and their cleanup.
  // The outer dispatch owns the lease. The caller supplies a fresh route
  // (including current focus and release ownership), never a fallback.
  func perform(in fence: SessionFence, owner: KeyGuardian.Owner, activity: Int,
    check: (_ releasing: Bool) throws -> KeyEventRoute, pause: () -> Void = { Thread.sleep(forTimeInterval: 0.008) },
    canRelease: (KeyEventRoute.Target, CGKeyCode) -> Bool,
    send: (KeyEventRoute, Event) -> KeyEventAttempt, verifyEffect: () throws -> Bool
  ) -> KeyGuardian.Result {
    guard claim(), let marker = fence.pressMarker else { return .refused }
    func live() -> Bool { fence.holding(owner, activity: activity) }
    func revalidate(releasing: Bool = false) throws -> KeyEventRoute {
      try Task.checkCancellation()
      // Tab can move focus on key-down. Its releases still belong to the
      // original route. Only verifyEffect can confirm the expected peer.
      let current = try releasing && route.chord.route == .focus ? route : check(releasing)
      // An app command still needs its verified internal window and cannot
      // borrow a modifier from that window or any other held route.
      guard let window = route.recipientWindow,
        fence.windowActivity?.isStale(window, activity: activity) == false,
        try fence.heldModifiers(target: window) == route.held else { throw Refusal.stale }
      try fence.checkDispatch(owner.lease, epoch: owner.epoch, action: owner.action, activity: activity)
      try Task.checkCancellation()
      return current
    }
    let receipt: KeyGuardian.Result
    switch route.form {
    case .flags:
      guard pairs.count == 1, let pair = pairs.first else { return .refused }
      // Rebuild the selected route once at the last pre-send check. Tab
      // can legitimately change the receiver, so only verifyEffect may
      // decide whether its postcondition holds after release.
      var attempt = KeyEventAttempt.notSent
      receipt = KeyStroke.send((pair.down, pair.up), in: fence, owner: owner, marker: marker,
        alive: live, ready: { (try? revalidate()) == route },
        down: { attempt = send(route, $0) }, release: {
          attempt == .notSent || (canRelease(route.target, pair.code) && send(route, $0) == .sent)
        })
      if receipt != .isolated && attempt == .notSent { return .refused }
      if receipt == .completed && attempt == .unconfirmed { return .interrupted }
    case .sequence:
      receipt = fence.keys.press(owner, marker: marker, alive: live) { active in
        sequence(check: { releasing in
          guard active() else { throw CancellationError() }
          let current = try revalidate(releasing: releasing)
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

  // Only inert steps can be replayed in a simulation without a guardian.
  // A prepared transport handle must go through perform and its marker.
  func run(check: () throws -> KeyEventRoute, pause: () -> Void,
    canRelease: (KeyEventRoute.Target, CGKeyCode) -> Bool, send: (KeyEventRoute, Event) -> KeyEventAttempt
  ) -> KeyGuardian.Result where Event == KeyEventStep {
    guard route.form == .sequence, claim() else { return .refused }
    return sequence(check: { _ in try check() }, pause: pause, canRelease: canRelease, send: send)
  }

  // A failed down acknowledgement can still mean delivery. Never retry it.
  // Even when ordinary input is no longer permitted, release the owned keys.
  private func sequence(check: (_ releasing: Bool) throws -> KeyEventRoute, pause: () -> Void,
    canRelease: (KeyEventRoute.Target, CGKeyCode) -> Bool, send: (KeyEventRoute, Event) -> KeyEventAttempt
  ) -> KeyGuardian.Result {
    var pressed = 0
    var interrupted = false
    var isolated = false
    for pair in pairs {
      if pressed > 0 { pause() }
      guard (try? check(false)) == route else {
        interrupted = true
        break
      }
      let attempt = send(route, pair.down)
      if attempt != .notSent { pressed += 1 }
      guard attempt == .sent else {
        interrupted = true
        break
      }
    }
    guard pressed > 0 else { return .refused }
    for pair in pairs.prefix(pressed).reversed() {
      if !interrupted && !isolated {
        pause()
        if (try? check(true)) != route { interrupted = true }
      }
      if !canRelease(route.target, pair.code) || send(route, pair.up) != .sent { isolated = true }
    }
    if isolated { return .isolated }
    guard !interrupted, (try? check(true)) == route else { return .interrupted }
    return .completed
  }
}
