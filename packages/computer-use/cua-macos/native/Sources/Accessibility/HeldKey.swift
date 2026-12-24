import AppKit
import Carbon

// The parent and the signed watcher independently resolve the same restricted
// chord. A held modifier is a PID-local flagsChanged pair, never a system key.
struct HeldKey {
  private static let modifiers: [String: (Int, CGEventFlags)] = [
    "meta": (kVK_Command, .maskCommand), "ctrl": (kVK_Control, .maskControl),
    "alt": (kVK_Option, .maskAlternate), "shift": (kVK_Shift, .maskShift),
  ]

  let stroke: KeyStroke
  let chord: KeyChord?
  let prior: CGEventFlags

  static func flags(_ names: [String]) throws -> CGEventFlags {
    var flags = CGEventFlags()
    for name in names {
      guard let (_, flag) = modifiers[name], !flags.contains(flag) else { throw Refusal.forbidden }
      flags.insert(flag)
    }
    return flags
  }

  init(_ name: String, _ held: [String], layout: @autoclosure () throws -> KeyboardLayout) throws {
    prior = try Self.flags(held)
    if let (virtual, flag) = Self.modifiers[name] {
      try demand(!prior.contains(flag))
      stroke = KeyStroke(code: CGKeyCode(virtual), flags: prior.union(flag))
      chord = nil
    } else {
      // Additional semantic routes (including Tab, creation, clipboard and
      // submission) are never authorized by a sequence of physical downs.
      try demand([
        "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End",
        "PageUp", "PageDown", "Backspace", "Delete", "b", "f",
      ].contains(name))
      let binding = try KeyChord(name, held)
      try demand(binding.directed && binding.flags == prior)
      if name == "b" || name == "f" { try demand(prior == .maskControl) }
      chord = binding
      stroke = try binding.resolve(layout())
    }
  }

  func events(tag: Int64, target: pid_t? = nil) throws -> (down: CGEvent, up: CGEvent) {
    let pair = try stroke.events(tag: tag)
    if let target {
      guard target > 1 else { throw Refusal.forbidden }
      for event in [pair.down, pair.up] {
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(target))
      }
    }
    if chord == nil {
      pair.down.type = .flagsChanged
      pair.up.type = .flagsChanged
      pair.up.flags = prior
    }
    return pair
  }
}

// Only the watcher's main run loop observes and consumes held-key events.
// A modifier changes flags in both directions and restores the prior flags.
final class HeldKeyReceipt: PressReceipt {
  private let binding: HeldKey
  private let sender: pid_t
  private let target: pid_t?
  private let tag: Int64
  private(set) var held = false
  private var up = false
  private var failed = false
  private var consumed = false
  var finished: Bool { up || failed }

  init(_ binding: HeldKey, sender: pid_t = getpid(), target: pid_t? = nil,
    tag: Int64 = .random(in: 1...Int64.max)) {
    self.binding = binding
    self.sender = sender
    self.target = target
    self.tag = tag
  }

  func events() throws -> (down: CGEvent, up: CGEvent) {
    try binding.events(tag: tag, target: target)
  }

  func observe(_ type: CGEventType, _ event: CGEvent) {
    observe(type, eventType: event.type, flags: event.flags, field: event.getIntegerValueField)
  }

  func observe(_ type: CGEventType, eventType: CGEventType, flags: CGEventFlags,
    field: (CGEventField) -> Int64
  ) {
    func reject(_ problem: InputDiagnostic.ReleaseProblem) {
      failed = true
      InputDiagnostic.releaseFailure(problem)
    }
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      return reject(.eventDisabled)
    }
    guard field(.eventSourceUserData) == tag else { return }
    let pid = field(.eventSourceUnixProcessID)
    guard pid == sender || pid == getpid() else { return }
    if let target, field(.eventTargetUnixProcessID) != Int64(target) {
      return reject(.targetChanged)
    }
    guard type == eventType else { return reject(.eventType) }
    guard field(.keyboardEventKeycode) == Int64(binding.stroke.code)
    else { return reject(.eventKey) }
    guard field(.keyboardEventAutorepeat) == 0 else { return reject(.eventRepeat) }
    let modifier = binding.chord == nil
    if !held {
      guard !finished else { return reject(.eventDuplicate) }
      guard type == (modifier ? .flagsChanged : .keyDown) else { return reject(.eventOrder) }
      guard pid == sender else { return reject(.eventSender) }
      guard flags == binding.stroke.flags else { return reject(.eventFlags) }
      held = true
    } else {
      guard type == (modifier ? .flagsChanged : .keyUp) else { return reject(.eventOrder) }
      guard pid == getpid() else { return reject(.eventSender) }
      guard flags == (modifier ? binding.prior : binding.stroke.flags)
      else { return reject(.eventFlags) }
      held = false
      up = true
    }
  }

  func received() -> Bool {
    defer { consumed = true }
    return up && !failed && !consumed
  }

  func install(_ pid: pid_t) throws -> CFMachPort {
    guard pid > 1, target == pid else { throw Refusal.forbidden }
    let mask: CGEventMask = binding.chord == nil
      ? 1 << CGEventType.flagsChanged.rawValue
      : (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)
    guard let tap = CGEvent.tapCreateForPid(
      pid: pid, place: .tailAppendEventTap, options: .listenOnly,
      eventsOfInterest: mask,
      callback: { _, type, event, context in
        if let context {
          Unmanaged<HeldKeyReceipt>.fromOpaque(context).takeUnretainedValue().observe(type, event)
        }
        return Unmanaged.passUnretained(event)
      }, userInfo: Unmanaged.passUnretained(self).toOpaque()),
      let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
    else { throw Refusal.unavailable }
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    guard CGEvent.tapIsEnabled(tap: tap) else {
      CFMachPortInvalidate(tap)
      throw Refusal.unavailable
    }
    return tap
  }
}
