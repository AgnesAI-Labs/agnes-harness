import AppKit

// These are separately approved, potentially focus-changing window writes.
// show keeps its original background-only restoration contract.
enum WindowLayout: String, CaseIterable {
  case move = "moveWindow"
  case resize = "resizeWindow"
  case zoom = "AXZoomWindow"
  case minimize = "minimizeWindow"
  case restore = "restoreWindow"
  case close = "closeWindow"

  var mechanism: WindowOperation {
    switch self {
    case .move: return .move
    case .resize: return .resize
    case .zoom: return .zoom
    case .minimize: return .minimize
    case .restore: return .restoreSelected
    case .close: return .close
    }
  }

  static func bounds(_ rect: CGRect) -> [CGFloat] {
    [rect.origin.x, rect.origin.y, rect.width, rect.height]
  }

  enum Argument {
    case position(CGPoint)
    case size(CGSize)
    case zoom(AXUIElement)
  }

  func argument(_ request: Object, scoped: Bool = true) throws -> Argument? {
    func integer(_ key: String, _ range: ClosedRange<Int>) throws -> CGFloat {
      guard let n = request[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
        let value = Int(exactly: n), range.contains(value) else { throw Refusal.forbidden }
      return CGFloat(value)
    }
    let base: Set<String> = scoped ? ["appHandle", "windowId"] : []
    switch self {
    case .move:
      try request.fields(base.union(["x", "y"]))
      return .position(CGPoint(x: try integer("x", -65535...65535),
        y: try integer("y", -65535...65535)))
    case .resize:
      try request.fields(base.union(["width", "height"]))
      return .size(CGSize(width: try integer("width", 1...65535),
        height: try integer("height", 1...65535)))
    default:
      try request.fields(base)
      return nil
    }
  }

  func destination(_ argument: Argument?, from original: CGRect, display: CGRect) throws -> CGRect? {
    var result = original
    switch self {
    case .move:
      guard case .position(let point) = argument else { throw Refusal.forbidden }
      result.origin = point
    case .resize:
      guard case .size(let size) = argument else { throw Refusal.forbidden }
      result.size = size
    default: return nil
    }
    guard result != original, result.isFiniteRect, !result.isEmpty, display.contains(result)
    else { throw Refusal.forbidden }
    return result
  }

  func closeButton(_ window: WindowRef) throws -> AXUIElement {
    guard let button = window.ax.element(kAXCloseButtonAttribute),
      button.belongs(to: window.owner.pid), button.same(kAXWindowAttribute, window.ax),
      button.read(kAXRoleAttribute) as? String == kAXButtonRole,
      try button.subrole() == kAXCloseButtonSubrole, button.enabled(for: kAXButtonRole),
      button.actions().contains(kAXPressAction)
    else { throw Refusal.forbidden }
    return button
  }

  func resolve(_ identity: WindowIdentity, minimized: Bool, onCurrentSpace: Bool) throws {
    guard identity.layout, minimized == (self == .restore),
      minimized ? identity.priorID != nil : onCurrentSpace
    else { throw Refusal.forbidden }
    let ax = identity.window.ax
    switch self {
    case .move: try demand(ax.writable(kAXPositionAttribute))
    case .resize: try demand(ax.writable(kAXSizeAttribute))
    case .zoom:
      try demand(identity.screenID != nil && identity.rect.isFiniteRect
        && identity.rect.size.width > 0 && identity.rect.size.height > 0)
    case .minimize, .restore: try demand(ax.writable(kAXMinimizedAttribute))
    case .close: _ = try closeButton(identity.window)
    }
  }

  func send(_ window: WindowRef, argument: Argument?, check: () throws -> Void) throws {
    let ax = window.ax
    switch self {
    case .zoom:
      guard case .zoom(let node) = argument else { throw Refusal.forbidden }
      try check()
      try AXInvocation.zoom { AXUIElementPerformAction(node, rawValue as CFString) }
    case .move:
      guard case .position(var point) = argument, let value = AXValueCreate(.cgPoint, &point)
      else { throw Refusal.forbidden }
      try ax.write(kAXPositionAttribute, value, beforeSend: check)
    case .resize:
      guard case .size(var size) = argument, let value = AXValueCreate(.cgSize, &size)
      else { throw Refusal.forbidden }
      try ax.write(kAXSizeAttribute, value, beforeSend: check)
    case .minimize, .restore:
      try ax.write(kAXMinimizedAttribute, self == .minimize ? kCFBooleanTrue : kCFBooleanFalse,
        beforeSend: check)
    case .close:
      let button = try closeButton(window)
      try check()
      guard AXUIElementPerformAction(button, kAXPressAction as CFString) == .success
      else { throw Refusal.unconfirmed }
    }
  }
}

extension WindowLayout {
  // Missing AX membership by itself cannot prove a close. The old CG layer
  // must disappear too, and a replacement (even a same-title twin) vetoes it.
  func membersMatch<Node: Equatable>(
    selected: Node, before: [Node], after: [Node]
  ) throws -> Bool {
    let actual = try WindowSnapshot.membership(after)
    let original = try WindowSnapshot.membership(before)
    guard before.contains(selected) else { throw Refusal.stale }
    if self == .close && actual == original { return false }
    let expected = self == .close ? before.filter { $0 != selected } : before
    guard try WindowSnapshot.membership(expected) == actual else { throw Refusal.stale }
    return true
  }

  static func closed(pid: pid_t, id: CGWindowID?, bounds: CGRect,
                     read: () throws -> [WindowLayer]) throws -> Bool {
    guard let id, id != kCGNullWindowID else { throw Refusal.stale }
    // During the close animation, on-screen and all-window queries can
    // disagree. Only the bounded landing loop may retry this read. A
    // missing sample never establishes removal or repeats the AX press.
    let layers: [WindowLayer]
    do { layers = try read() } catch Refusal.unavailable { return false }
    guard !layers.contains(where: { $0.pid == pid && $0.id == id }) else { return false }
    try WindowSnapshot.checkRemoval(layers, pid: pid, id: id, bounds: bounds)
    return true
  }

  struct Reading: Equatable {
    let rect: CGRect?
    let receiver: AXUIElement?
  }
}

extension Desktop {
  func performLayout(
    _ layout: WindowLayout, plan: WindowCommand, identity: WindowIdentity, root: AXUIElement,
    front: NSRunningApplication, attempt: WindowAttempt, check: () throws -> Void,
    beforeSend: () throws -> Void
  ) throws {
    let selected = identity.window.ax
    guard let display = identity.pointerDisplay, plan.mechanism == layout.mechanism
    else { throw Refusal.stale }
    let destination = try layout.destination(plan.argument, from: identity.rect, display: display.bounds)
    func peers() throws -> [AXUIElement] {
      guard let windows = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement]
      else { throw Refusal.unavailable }
      return windows
    }
    try check()
    let before = try peers()
    let membership = try WindowSnapshot.membership(before)
    guard before.contains(selected) else { throw Refusal.stale }
    let prior = root.element(kAXFocusedWindowAttribute)
    let siblings = try before.filter { $0 != selected }.map { ax in
      guard let bounds = ax.bounds, bounds != destination,
        let minimized = try ax.checkedRead(kAXMinimizedAttribute) as? Bool
      else { throw Refusal.ambiguous }
      return (ax, bounds, minimized)
    }
    defer {
      if attempt.dispatched != false {
        invalidateWindows()
        if layout == .minimize { lastMinimized = identity }
      }
    }
    try layout.send(identity.window, argument: plan.argument) {
      guard try WindowSnapshot.membership(peers()) == membership,
        root.element(kAXFocusedWindowAttribute) == prior else { throw Refusal.stale }
      try beforeSend()
    }
    attempt.dispatched = true
    func verify() throws {
      try check()
      guard NSWorkspace.shared.frontmostApplication == front, try !process.validate().isHidden
      else { throw Refusal.unconfirmed }
    }
    let reading: WindowLayout.Reading = try WindowRecovery.landing(check: verify) {
      // AppKit can be busy animating minimization or restoration. Only
      // retry reading the same instance, never the dispatched AX setter.
      let current = try root.applicationWindows(deadline: plan.deadline, check: verify)
      guard try layout.membersMatch(selected: selected, before: before, after: current)
      else { return nil }
      for (ax, bounds, minimized) in siblings {
        guard ax.bounds == bounds, ax.read(kAXMinimizedAttribute) as? Bool == minimized
        else { throw Refusal.stale }
      }
      let receiver = root.element(kAXFocusedWindowAttribute)
      if let receiver, !current.contains(receiver) { return nil }
      switch layout {
      case .close:
        guard try WindowLayout.closed(pid: process.pid, id: identity.screenID, bounds: identity.rect,
          read: { try WindowLayer.current(includingOffscreenFor: process.pid) })
        else { return nil }
        return .init(rect: nil, receiver: receiver)
      case .minimize:
        guard selected.read(kAXMinimizedAttribute) as? Bool == true else { return nil }
        guard try !WindowLayer.current().contains(where: { $0.id == identity.screenID })
        else { return nil }
        try identity.window.validate(minimized: true, knownStandard: true)
        guard selected.bounds == identity.rect,
          selected.read(kAXTitleAttribute) as? String == identity.title
        else { throw Refusal.stale }
        return .init(rect: nil, receiver: receiver)
      case .restore, .move, .resize, .zoom:
        guard selected.read(kAXMinimizedAttribute) as? Bool == false,
          let sample = try WindowRecovery.Readback.sample(identity.window, root: root,
            previous: identity, single: false) else { return nil }
        if layout == .zoom, sample.window.rect.size == identity.rect.size { return nil }
        if destination != nil, sample.window.rect == identity.rect {
          return nil
        }
        guard sample.receiver == receiver.map({ $0 == selected }) else { return nil }
        attempt.feedback = sample.window
        return .init(rect: sample.window.rect, receiver: receiver)
      }
    }
    if let receiver = reading.receiver { attempt.receiver = receiver == selected }
    if front != (try process.validate()) {
      attempt.focusChanged = false
    } else if let prior, let receiver = reading.receiver {
      attempt.focusChanged = prior != receiver
    }
    if let rect = reading.rect {
      attempt.onCurrentSpace = true
      attempt.bounds = rect
      if let destination, rect != destination { throw Refusal.unconfirmed }
    }
    try verify()
    if layout == .zoom {
      guard let current = attempt.feedback, let originalID = identity.screenID, let currentID = current.screenID,
        identity.window.binding == current.window.binding else { throw Refusal.unconfirmed }
      try AXInvocation.confirmZoom(before: (originalID, identity.rect.size), after: (currentID, current.rect.size))
    }
    attempt.verifiedLayout = true
  }
}
