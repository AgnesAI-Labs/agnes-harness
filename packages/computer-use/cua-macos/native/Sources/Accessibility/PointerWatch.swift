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

  var valid: Bool {
    let allowed: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift]
    return flags & ~allowed.rawValue == 0
      && (clicks == 1 || (clicks == 2 && button == .left && end == nil))
      && end != start
      && [start, end].compactMap { $0 }.allSatisfy {
        $0.x.isFinite && $0.y.isFinite && abs($0.x) < 1e6 && abs($0.y) < 1e6
      }
  }

  func acceptsAtomicHold(_ milliseconds: Int) -> Bool {
    (end == nil ? PointerRequest.clickHold : PointerRequest.dragDuration).contains(milliseconds)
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

// Only used on the watcher's main run loop. Never sample an untagged
// event's location. Release at the last observed position, even on EOF.
final class PointerReceipt: PressReceipt {
  let pair: PointerPair
  let sender: pid_t
  let tag: Int64
  private(set) var position: CGPoint
  private(set) var held = false
  var onDown: (() -> Void)?
  private var up = false
  private var failed = false
  var finished: Bool { up || failed }
  init(_ pair: PointerPair, sender: pid_t, tag: Int64) {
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
    let pid = event.getIntegerValueField(.eventSourceUnixProcessID)
    guard type == event.type, event.flags.rawValue == pair.flags,
      event.getIntegerValueField(.mouseEventButtonNumber) == Int64(pair.button.cg.rawValue),
      event.getIntegerValueField(.mouseEventClickState) == Int64(pair.clicks)
    else {
      failed = true
      return
    }
    if type == pair.button.down, pid == sender, !held, !finished, event.location == pair.start {
      held = true
      onDown?()
    } else if type == pair.button.drag, pid == sender, held, !finished, let end = pair.end,
      advances(to: event.location, end: end)
    {
      position = event.location
    } else if type == pair.button.up, pid == getpid(), held, !up, event.location == position {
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

  static func run(_ link: WatchLink, config: KeyWatch.Binding, pair: PointerPair) throws {
    let receipt = PointerReceipt(pair, sender: config.parent, tag: config.tag)
    if pair.end != nil { receipt.onDown = { _ = link.send(Data([4])) } }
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
      link, hold: config.hold, receipt: receipt,
      canRelease: {
        config.current && !CGEventSource.buttonState(.hidSystemState, button: pair.button.cg)
      }
    ) {
      release.location = receipt.position
      release.timestamp = DispatchTime.now().uptimeNanoseconds
      release.postToPid(config.target)
    }
    guard ok, config.current, PointerPair.released else { throw Refusal.unconfirmed }
    let complete = pair.end == nil || receipt.position == pair.end
    try demand(link.send(Data([complete ? 2 : 3])))
  }
}
