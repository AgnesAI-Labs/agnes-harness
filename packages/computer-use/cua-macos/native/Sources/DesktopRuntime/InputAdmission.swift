import AppKit

// The public way is insufficient: AX layout and a foreground switch both
// advertise "focus", but only the latter acquires the user's keyboard.
enum InputAdmission: String {
  case background, show, activate, directedPointer, directedKey, system, release

  init(_ operation: WindowOperation) {
    switch operation {
    case .unhide, .reopen, .restore, .restoreElsewhere, .restoreSelected: self = .show
    case .activate, .raise: self = .activate
    case .move, .resize, .zoom, .minimize, .close, .satisfied: self = .background
    }
  }

  static func device(pointer: Bool, focused: Bool) -> Self {
    pointer ? .directedPointer : focused ? .directedKey : .background
  }

  var budget: Duration {
    switch self {
    case .show: return .seconds(2)
    case .activate: return .seconds(4)
    case .system: return .seconds(1)
    default: return .zero
    }
  }

  private static let keyboard: [CGEventType] = [.keyDown, .keyUp, .flagsChanged]
  private static let pointer: [CGEventType] = [
    .mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
    .otherMouseDown, .otherMouseUp, .leftMouseDragged, .rightMouseDragged,
    .otherMouseDragged, .scrollWheel,
  ]

  static func buttonsDown() -> Bool {
    [CGMouseButton.left, .center, .right].contains {
      CGEventSource.buttonState(.hidSystemState, button: $0)
    }
  }

  private static func held() -> Bool {
    buttonsDown() || (0..<128).contains {
      CGEventSource.keyState(.hidSystemState, key: CGKeyCode($0))
    }
  }

  // Sample current state without installing a tap. Listen access is
  // checked only by operations that actually monitor events.
  static var recoveryReady: Bool {
    desktopAvailable() && system.ready
      && PointerPair.released && (try? KeyboardPlan.released(nil)) != nil
      && !(0..<128).contains { CGEventSource.keyState(.combinedSessionState, key: CGKeyCode($0)) }
  }

  func ready(age: (CGEventType) -> TimeInterval, held: () -> Bool) -> Bool {
    guard budget > .zero else { return true }
    let gap = self == .activate ? 1.0 : 0.5
    let types = self == .system ? Self.keyboard + Self.pointer : Self.keyboard
    return types.allSatisfy {
      let elapsed = age($0)
      return elapsed.isFinite && elapsed >= gap
    } && !held()
  }

  var ready: Bool {
    ready(age: { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) },
      held: Self.held)
  }

  // A revoke or the remaining call budget can win even when the last
  // HID sample reports quiet. Use the same check before and after yielding.
  fileprivate func sample(until deadline: ContinuousClock.Instant,
    now: () -> ContinuousClock.Instant = { .now }, ready: () -> Bool,
    check: () throws -> Void
  ) throws -> Bool {
    try check()
    guard budget > .zero else { return true }
    guard now() < deadline else { throw InputYield() }
    let quiet = ready()
    try check()
    guard now() < deadline else { throw InputYield() }
    return quiet
  }

  // No wait inside the dispatch fence, during a press or during readback.
  func wait(until deadline: ContinuousClock.Instant,
    now: () -> ContinuousClock.Instant = { .now }, ready: () -> Bool,
    check: () throws -> Void, pause: () throws -> Void
  ) throws {
    while try !sample(until: deadline, now: now, ready: ready, check: check) { try pause() }
  }
}

struct WindowAdmission {
  let trace: InputDiagnostic?
  let scheduler: RequestScheduler
  let ticket: RequestScheduler.Ticket
  let deadline: ContinuousClock.Instant
  let revalidate: () throws -> Void

  func admit(_ plan: WindowCommand, access: SessionFence, activity: Int) throws {
    let policy = InputAdmission(plan.mechanism)
    trace?.policy = policy
    guard policy.budget > .zero else { return }
    let selection = access.windowActivity?.selection
    let start = ContinuousClock.now
    let queueEnd = ticket.received + .seconds(5)
    let end = min(deadline, plan.deadline, start + policy.budget, queueEnd)
    func check() throws {
      try Task.checkCancellation()
      guard .now < queueEnd else { throw RequestScheduler.Timeout() }
      try access.check(plan.lease, plan.epoch)
      try access.requireControl()
      guard access.activity == activity,
        access.windowActivity?.matches(selection: selection, activity: activity) != false
      else { throw Refusal.stale }
    }
    if try policy.sample(until: end, ready: { policy.ready }, check: check) { return }
    trace?.stage = .admission
    trace?.input = InputAdmission.buttonsDown() ? .held : .keyboard
    defer { trace?.waited = start.duration(to: .now) }
    guard let front = NSWorkspace.shared.frontmostApplication else { throw Refusal.unavailable }
    while true {
      trace?.stage = .admission
      try scheduler.yieldWhileWaiting(ticket, deadline: end) {
        try policy.wait(until: end, ready: { policy.ready }, check: check) {
          let remaining = ContinuousClock.now.duration(to: end)
          if remaining > .zero {
            Thread.sleep(forTimeInterval: min(0.025, Double(remaining.components.seconds)
              + Double(remaining.components.attoseconds) / 1e18))
          }
        }
      }
      trace?.stage = .beforeSend
      try revalidate()
      let quiet = try policy.sample(until: end, ready: { policy.ready }, check: check)
      guard front == NSWorkspace.shared.frontmostApplication else { throw Refusal.stale }
      if quiet { return }
    }
  }
}
