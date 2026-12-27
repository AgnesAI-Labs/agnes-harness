import AppKit

protocol PressReceipt: AnyObject {
  var held: Bool { get }
  var finished: Bool { get }
  func received() -> Bool
}

// The child receives a bounded description, never event bytes, a command
// stream, arbitrary flags or permission to generate a down.
struct PointerPair: Codable {
  let button: PointerRequest.Button
  let flags: UInt64
  let clicks: Int
  let start: CGPoint
  let end: CGPoint?
  var drag: PointerRequest.DragTiming? = nil
  var window: PointerWindow? = nil
  // Evidence for a foreground PID tap only. Never selects a private route.
  var foreground: PointerWindow? = nil

  var valid: Bool {
    let allowed: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift]
    return (window == nil || foreground == nil) && flags & ~allowed.rawValue == 0
      && (clicks == 1 || (clicks == 2 && button == .left && end == nil))
      && end != start
      && (end == nil ? drag == nil : drag?.valid == true)
      && [start, end].compactMap { $0 }.allSatisfy {
        $0.x.isFinite && $0.y.isFinite && abs($0.x) < 1e6 && abs($0.y) < 1e6
          && ((window ?? foreground)?.contains($0) ?? true)
      }
  }

  func acceptsAtomicHold(_ milliseconds: Int) -> Bool {
    if end == nil {
      return drag == nil && PointerRequest.clickHold.contains(milliseconds)
        && (clicks == 1 || milliseconds < KeyWatch.heldLimit)
    }
    return drag?.valid == true && drag?.duration == milliseconds
  }

  func event(_ type: CGEventType, at point: CGPoint, tag: Int64) throws -> CGEvent {
    guard valid, let source = CGEventSource(stateID: .privateState),
      let e = CGEvent(
        mouseEventSource: source, mouseType: type,
        mouseCursorPosition: point, mouseButton: button.cg)
    else { throw Refusal.unavailable }
    e.flags = CGEventFlags(rawValue: flags)
    e.setIntegerValueField(.eventSourceUserData, value: tag)
    e.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
    e.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.cg.rawValue))
    return e
  }

  static var released: Bool {
    [.left, .right, .center].allSatisfy { button in
      !CGEventSource.buttonState(.hidSystemState, button: button)
        && !CGEventSource.buttonState(.combinedSessionState, button: button)
    }
  }
}

// The posting worker and the watcher derive the same path from the
// existing binding. Do not accept a step count from a tool request.
struct PointerDragPath {
  let start, end: CGPoint
  let duration, steps: Int

  init?(from start: CGPoint, to end: CGPoint?, drag: PointerRequest.DragTiming?) {
    guard let end, end != start, let drag, drag.valid else { return nil }
    self.start = start
    self.end = end
    duration = drag.duration
    steps = drag.steps
  }

  func point(_ step: Int) -> CGPoint {
    if step == steps { return end }
    let t = CGFloat(step) / CGFloat(steps)
    return CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
  }

  // Each move opens its interval, with the last interval ending at up.
  // Compute from down so fractional milliseconds never accumulate drift.
  func boundary(_ index: Int, from began: DispatchTime) -> DispatchTime {
    began + .nanoseconds((index * duration * 1_000_000 + steps - 1) / steps)
  }
}

// A process-only up cannot select between siblings. Retain the sole AX
// object and its CG identity before arming, then compare both on cleanup.
// Losing foreground to another app does not transfer the release.
struct PIDPointerReceiver<Node: Equatable>: Equatable {
  let original: Node
  let window: PointerWindow

  init(pid: pid_t, peers: [Node], layers: [WindowLayer]) throws {
    let candidates = layers.filter { $0.pid == pid && ($0.layer == 0 || ($0.onScreen && $0.alpha > 0)) }
    guard pid > 1, peers.count == 1, let original = peers.first,
      candidates.count == 1, let layer = candidates.first, layer.layer == 0,
      layer.onScreen, layer.alpha == 1, layer.id != kCGNullWindowID,
      layers.filter({ $0.id == layer.id }).count == 1
    else { throw Refusal.ambiguous }
    self.original = original
    window = PointerWindow(number: layer.id, bounds: layer.bounds)
  }
}

extension PIDPointerReceiver where Node == AXUIElement {
  static func read(_ config: KeyWatch.Binding) throws -> Self {
    let budget = AXReadBudget(deadline: .now + .milliseconds(60))
    let app = AXUIElementCreateApplication(config.target)
    guard config.current,
      let peers = try app.checkedRead(kAXWindowsAttribute, budget: budget) as? [AXUIElement]
    else { throw Refusal.stale }
    let receiver = try Self(pid: config.target, peers: peers, layers: WindowLayer.inventory(pid: config.target))
    guard receiver.original.belongs(to: config.target),
      try receiver.original.checkedRead(kAXModalAttribute, budget: budget) as? Bool == false,
      config.current else { throw Refusal.stale }
    try budget.spend(0)
    return receiver
  }

  static func arm(_ config: KeyWatch.Binding, pair: PointerPair) throws -> Self {
    let receiver = try read(config)
    let app = AXUIElementCreateApplication(config.target)
    guard try app.checkedElement(kAXFocusedWindowAttribute) == receiver.original,
      receiver.original.bounds == receiver.window.bounds, receiver.window.contains(pair.start)
    else { throw Refusal.stale }
    if let foreground = pair.foreground {
      guard foreground == receiver.window else { throw Refusal.stale }
    } else {
      // A separate toggleMouse down carries no requested coordinates.
      guard config.hold == KeyWatch.heldLimit, pair.end == nil, pair.clicks == 1, pair.flags == 0,
        CGEvent(source: nil)?.location == pair.start else { throw Refusal.stale }
    }
    return receiver
  }
}

// Only used on the watcher's main run loop. Never sample an untagged
// event's location. Release at the last observed position, even on EOF.
final class PointerReceipt: PressReceipt {
  let pair: PointerPair
  let sender: pid_t
  let tag: Int64
  private(set) var position: CGPoint
  private var moves = [CGPoint]()
  private let target: PointerDelivery.Target?
  private let acknowledgeMove: () -> Bool
  private(set) var held = false
  private var up = false
  private var failed = false
  var finished: Bool { up || failed }
  init(_ pair: PointerPair, sender: pid_t, tag: Int64, pid: pid_t? = nil,
    acknowledgeMove: @escaping () -> Bool = { false })
  {
    self.target = (pair.window ?? pair.foreground).map { .init(pid: pid ?? 0, window: $0.number) }
    self.acknowledgeMove = acknowledgeMove
    self.pair = pair
    self.sender = sender
    self.tag = tag
    position = pair.start
  }

  func observe(_ type: CGEventType, _ event: CGEvent) {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      failed = true
      return
    }
    guard event.getIntegerValueField(.eventSourceUserData) == tag else { return }
    guard let pid = pid_t(exactly: event.getIntegerValueField(.eventSourceUnixProcessID)),
      type == event.type, event.flags.rawValue == pair.flags,
      event.getIntegerValueField(.mouseEventButtonNumber) == Int64(pair.button.cg.rawValue),
      event.getIntegerValueField(.mouseEventClickState) == Int64(pair.clicks)
    else {
      failed = true
      return
    }
    observeTagged(type, pid: pid, point: event.location,
      destination: event.getIntegerValueField(.eventTargetUnixProcessID),
      under: event.getIntegerValueField(.mouseEventWindowUnderMousePointer),
      handler: event.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent))
  }

  func observeTagged(_ type: CGEventType, pid: pid_t, point: CGPoint,
    destination: Int64 = 0, under: Int64 = 0, handler: Int64 = 0)
  {
    if let target, !target.matches(pid: destination, under: under, handler: handler) {
      // A PID tap can omit window fields. A tagged down at the exact
      // point then needs cleanup on the independently retained receiver,
      // but must not earn a down acknowledgement or authorize a drag.
      if pair.foreground != nil, target.pid > 1, type == pair.button.down, pid == sender,
        !held, !finished, point == pair.start, destination == Int64(target.pid),
        (under == 0 || under == Int64(target.window)),
        (handler == 0 || handler == Int64(target.window))
      {
        held = true
      }
      failed = true
      return
    }
    if type == pair.button.down, pid == sender, !held, !finished, point == pair.start {
      held = true
    } else if type == pair.button.drag, pid == sender, held, !finished, let end = pair.end,
      advances(to: point, end: end)
    {
      if pair.window != nil {
        guard let path = PointerDragPath(from: pair.start, to: end, drag: pair.drag),
          moves.count < path.steps, point == path.point(moves.count + 1)
        else { failed = true; return }
      }
      position = point
      // Even if a tap missed a step, cleanup must follow the last owned
      // point. Retain at most one extra move to detect an overlong path.
      if moves.count <= PointerRequest.DragTiming.maxSteps { moves.append(point) }
      if pair.window != nil && !acknowledgeMove() { failed = true }
    } else if type == pair.button.up, pid == getpid(), held, !up, point == position {
      held = false
      up = true
    } else {
      failed = true
    }
  }

  private func advances(to next: CGPoint, end: CGPoint) -> Bool {
    let dx = end.x - pair.start.x, dy = end.y - pair.start.y
    let t = abs(dx) >= abs(dy) ? (next.x - pair.start.x) / dx : (next.y - pair.start.y) / dy
    return t > 0 && t <= 1
      && abs(next.x - (pair.start.x + dx * t)) < 0.001
      && abs(next.y - (pair.start.y + dy * t)) < 0.001
      && (next.x - position.x) * dx + (next.y - position.y) * dy > 0
  }

  func received() -> Bool { up && !failed }

  func complete(hold: Int) -> Bool {
    guard received() else { return false }
    guard let end = pair.end else { return true }
    guard position == end, pair.acceptsAtomicHold(hold),
      let path = PointerDragPath(from: pair.start, to: end, drag: pair.drag),
      moves.count == path.steps else { return false }
    return moves.enumerated().allSatisfy { index, point in
      let expected = path.point(index + 1)
      return abs(point.x - expected.x) < 0.001 && abs(point.y - expected.y) < 0.001
    }
  }

  static func run(_ link: WatchLink, config: KeyWatch.Binding, pair: PointerPair) throws {
    let windowRelease = try WindowPointerPress.prepare(config, releasing: true)
    let receiver = try windowRelease == nil ? PIDPointerReceiver<AXUIElement>.arm(config, pair: pair) : nil
    var observed = pair
    observed.foreground = receiver?.window
    let receipt = PointerReceipt(observed, sender: config.parent, tag: config.tag, pid: config.target,
      acknowledgeMove: { link.send(Data([5])) })
    let release = try pair.event(pair.button.up, at: pair.start, tag: config.tag)
    let mask = [pair.button.down, pair.button.drag, pair.button.up].reduce(CGEventMask(0)) {
      $0 | (1 << $1.rawValue)
    }
    guard
      let tap = CGEvent.tapCreateForPid(
        pid: config.target, place: .tailAppendEventTap, options: .listenOnly,
        eventsOfInterest: mask,
        callback: { _, type, event, context in
          if let context {
            Unmanaged<PointerReceipt>.fromOpaque(context).takeUnretainedValue().observe(type, event)
          }
          return Unmanaged.passUnretained(event)
        }, userInfo: Unmanaged.passUnretained(receipt).toOpaque()),
      let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
    else { throw Refusal.unavailable }
    defer { CFMachPortInvalidate(tap) }
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    guard config.current, CGEvent.tapIsEnabled(tap: tap), link.send(Data([1]))
    else { throw Refusal.unavailable }
    let ok = KeyWatch.monitor(
      link, hold: config.hold, receipt: receipt, dragging: pair.end != nil,
      canRelease: {
        if let receiver, (try? PIDPointerReceiver<AXUIElement>.read(config)) != receiver { return false }
        return config.current && CGPreflightPostEventAccess()
          && !CGEventSource.buttonState(.hidSystemState, button: pair.button.cg)
      }
    ) {
      if let windowRelease {
        _ = windowRelease.post(pair.button.up, at: receipt.position)
      } else {
        release.location = receipt.position
        release.timestamp = DispatchTime.now().uptimeNanoseconds
        release.postToPid(config.target)
      }
    }
    guard ok, config.current, PointerPair.released else { throw Refusal.unconfirmed }
    let complete = receipt.complete(hold: config.hold)
    try demand(link.send(Data([complete ? 2 : 3])))
  }
}
