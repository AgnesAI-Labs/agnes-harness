import AppKit

struct UserBusy: Error {}
// A stationary hover or insufficient idle time can clear without a new grant.
struct InputYield: Error {}

// No key values, text, screen contents or pointer history. Counters retain
// changes across review, even when the user restores the original text.
final class ActivityTracker {
  private static let types: [CGEventType] = [
    .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged,
    .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .flagsChanged,
  ]
  static func count() -> Int {
    types.reduce(0) {
      $0 + Int(CGEventSource.counterForEventType(.combinedSessionState, eventType: $1))
    }
  }

  struct Stamp {
    let count: Int
    let left: UInt32
    let uptime: TimeInterval
  }
  static func stamp(_ fence: SessionFence) -> Stamp {
    if let windows = fence.windowActivity { return windows.stamp() }
    let left = CGEventSource.counterForEventType(
      .combinedSessionState, eventType: .leftMouseDown)
    return Stamp(count: fence.activity, left: left, uptime: ProcessInfo.processInfo.systemUptime)
  }
  private let lock = NSLock()
  private var desktopClick: TimeInterval?
  private var monitor: Any?
  private var hover = [CGWindowID: ContinuousClock.Instant]()

  // Only a mouse down actually delivered to the authenticated Desktop can
  // account for a step review. Missing or ambiguous evidence never exempts it.
  func beginReviewMonitoring(_ desktop: pid_t, fence: SessionFence) {
    let mask: NSEvent.EventTypeMask = fence.windowActivity == nil ? .leftMouseDown : [
      .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseUp, .rightMouseUp, .otherMouseUp,
      .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .keyUp, .flagsChanged,
    ]
    monitor = NSEvent.addGlobalMonitorForEvents(matching: mask) { [weak self, weak fence] event in
      guard let self, let fence else { return }
      let cg = event.cgEvent
      if let cg, fence.windowActivity != nil, WindowActivity.isOwn(cg) { return }
      if let cg, event.type == .leftMouseDown,
        cg.getIntegerValueField(.eventTargetUnixProcessID) == Int64(desktop) {
        self.recordDesktopClick(at: event.timestamp)
        fence.windowActivity?.desktopClick()
      }
      if fence.windowActivity?.receive(event, cg: cg) == true { fence.keys.cancel() }
    }
    if monitor == nil && fence.windowActivity != nil { fence.invalidate() }
  }
  func recordDesktopClick(at uptime: TimeInterval) {
    lock.withLock { desktopClick = uptime }
  }
  func endReviewMonitoring() {
    if let monitor { NSEvent.removeMonitor(monitor) }
    monitor = nil
    lock.withLock { desktopClick = nil }
  }

  func allows(_ original: Stamp, current: Stamp, step: Bool) -> Bool {
    guard original.uptime.isFinite, original.uptime >= 0,
      current.uptime.isFinite, current.uptime >= original.uptime else { return false }
    if current.count == original.count && current.left == original.left { return true }
    return step && current.count == original.count + 1 && current.left == original.left &+ 1
      && lock.withLock {
        guard let click = desktopClick else { return false }
        return click > original.uptime && click <= current.uptime
      }
  }

  func allowsChord(_ original: Stamp, current: Stamp, appMode: Bool) -> Bool {
    // An ordinary app action has no approval click to subtract. Step mode
    // requires exactly one click in the authenticated Desktop, as before.
    allows(original, current: current, step: !appMode)
      && (appMode || current.count == original.count + 1)
  }

  // Bind the first dispatch check to the same observation used before
  // review. A verified click can advance it once, after token verification.
  func withReview<T>(
    _ fence: SessionFence, original: Stamp, current: Stamp, step: Bool,
    check: @escaping () throws -> Void, execute: () throws -> T
  ) rethrows -> T {
    let allowed = allows(original, current: current, step: step)
    if !allowed { fence.takeover() }
    var checked = false
    return try fence.guarding(
      activity: current.count, original: original.count,
      {
        if !checked {
          try fence.acceptReview(original.count, current: current.count, allowed: allowed)
          checked = true
        }
        try check()
      }, execute)
  }

  enum Hit { case outside, target, unknown }

  // Resolve the real pointing device against the topmost window on this
  // Space. A rectangle alone cannot identify a window or prove a hit.
  static func hit(_ identity: WindowIdentity) -> Hit {
    guard let point = CGEvent(source: nil)?.location, point.x.isFinite, point.y.isFinite
    else { return .unknown }
    guard identity.rect.contains(point) else { return .outside }
    let top = { VisualCoordinator.topWindow(at: point) }
    let number = Thread.isMainThread ? top() : DispatchQueue.main.sync(execute: top)
    guard let id = CGWindowID(exactly: number), id != kCGNullWindowID,
      let layers = try? WindowLayer.current()
    else { return .unknown }
    guard let window = identity.screenID else { return .unknown }
    return hit(layers, top: id, pid: identity.window.owner.pid, rect: identity.rect, window: window)
  }

  static func hit(_ layers: [WindowLayer], top: CGWindowID, pid: pid_t, rect: CGRect,
    window: CGWindowID) -> Hit {
    let hits = layers.filter { $0.id == top }
    guard top != 0, window != 0, hits.count == 1, let front = hits.first,
      front.pid > 0, front.onScreen, front.alpha > 0 else { return .unknown }
    // A reused number must never look like a quiet exit into another app.
    if top == window {
      guard front.pid == pid, front.layer == 0, front.bounds == rect else { return .unknown }
    }
    guard front.pid == pid else { return .outside }
    let candidates = layers.filter { $0.pid == pid && $0.bounds == rect && $0.layer == 0 }
    guard candidates.count == 1, candidates[0].id == window else { return .unknown }
    return window == top ? .target : .outside
  }

  func quiet(_ hit: Hit, window: CGWindowID = 0, now: ContinuousClock.Instant = .now,
    movementAge: TimeInterval = .greatestFiniteMagnitude) -> Bool {
    // Another window must not reset this window's pointer protection.
    hover = hover.filter { $0.value + .milliseconds(500) > now || movementAge < 0.5 }
    guard hit == .outside else {
      hover[window] = now
      return false
    }
    return hover[window] == nil && movementAge.isFinite && movementAge >= 0
  }

  static func checkAppAction() throws {
    guard !CGEventSource.buttonState(.combinedSessionState, button: .left),
      !CGEventSource.buttonState(.combinedSessionState, button: .right),
      !CGEventSource.buttonState(.combinedSessionState, button: .center), idle
    else { throw UserBusy() }
  }

  #if DEBUG
    @TaskLocal static var sampledAge: (@Sendable (CGEventType) -> TimeInterval)?
  #endif
  static func age(_ type: CGEventType) -> TimeInterval {
    #if DEBUG
      if let sampledAge { return sampledAge(type) }
    #endif
    return CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: type)
  }

  static var idle: Bool {
    (types + [.mouseMoved, .leftMouseUp, .rightMouseUp, .otherMouseUp, .keyUp]).allSatisfy {
      let age = Self.age($0)
      return age.isFinite && age >= 1
    }
  }

  func check(_ identity: WindowIdentity, focusing: Bool, scoped: Bool, pointer: Bool = false) throws {
    if scoped {
      // AX edits and PID-directed keyboard events do not use the physical pointer.
      guard InputAdmission.device(pointer: pointer, focused: focusing) == .directedPointer else { return }
      guard !InputAdmission.buttonsDown() else { throw InputYield() }
      guard let window = identity.screenID,
        quiet(Self.hit(identity), window: window, movementAge: Self.age(.mouseMoved))
      else { throw InputYield() }
      return
    }
    let moving = CGEventSource.secondsSinceLastEventType(
      .combinedSessionState, eventType: .mouseMoved)
    guard !CGEventSource.buttonState(.combinedSessionState, button: .left),
      !CGEventSource.buttonState(.combinedSessionState, button: .right),
      !CGEventSource.buttonState(.combinedSessionState, button: .center)
    else { throw UserBusy() }
    guard quiet(Self.hit(identity), movementAge: moving),
      !focusing || Self.idle
    else { throw InputYield() }
  }
}
