import AppKit

extension WindowIdentity {
  func checkState(minimized: Bool) throws {
    if !minimized { return try check() }
    try window.validate(minimized: true, knownStandard: knownStandard)
    guard window.ax.bounds == rect, window.ax.read(kAXTitleAttribute) as? String == title else {
      throw Refusal.stale
    }
  }
}

enum WindowOperation: String {
  case unhide = "NSRunningApplication.unhide"
  case reopen = "kAEReopenApplication"
  case restore = "AXMinimized"
  case restoreElsewhere = "AXMinimized.otherSpace"
  case move = "AXPosition"
  case resize = "AXSize"
  case zoom = "AXZoomWindow"
  case minimize = "AXMinimized.true"
  case restoreSelected = "AXMinimized.false"
  case close = "AXCloseButton.AXPress"
  case raise = "AXRaise"
  case activate = "NSRunningApplication"
  case satisfied = "already_satisfied"

  var way: String {
    switch self {
    case .satisfied: return "background"
    case .restore, .restoreElsewhere, .unhide, .reopen: return "restore"
    case .raise, .activate, .move, .resize, .zoom, .minimize, .restoreSelected, .close: return "focus"
    }
  }

  // AppKit can stop servicing AX reads during the Dock animation. Only poll
  // the original element after a successful send, then fully rebind below.
  static func awaitRestoration(
    check: () throws -> Void, minimized: () throws -> Bool?,
    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.05) }
  ) throws {
    let deadline = ContinuousClock.now + .seconds(1)
    for attempt in 0..<8 {
      try check()
      guard .now < deadline else { break }
      let state: Bool?
      do { state = try minimized() } catch Refusal.unavailable { state = nil }
      if state == false {
        try check()
        guard .now < deadline else { break }
        return
      }
      if attempt < 7 { pause() }
    }
    throw Refusal.unconfirmed
  }

  static func resolve(
    _ action: String, minimized: Bool, active: Bool, focused: Bool, onCurrentSpace: Bool
  ) throws -> Self {
    switch action {
    case "show" where minimized && !active && onCurrentSpace: return .restore
    case "show" where !minimized && onCurrentSpace: return .satisfied
    case "activate" where !minimized && onCurrentSpace:
      if active { return focused ? .satisfied : .raise }
      guard focused else { throw Refusal.ambiguous }
      return .activate
    default: throw Refusal.forbidden
    }
  }
}

extension Desktop {
  // Multi-window activation must stay on the same verified focused receiver.
  func windowOperation(_ action: String, target: String, deadline: ContinuousClock.Instant = .now + .seconds(1)) throws -> WindowOperation {
    guard authorizedDesktop, !ownedSample, desktopAvailable(), Permissions.accessibilityGranted
    else { throw Refusal.forbidden }
    if target == instance && action == "show" {
      guard let snapshot = windowSnapshot, snapshot.instance == instance, snapshot.inventoryConsistent,
        snapshot.expires > .now, snapshot.rows.isEmpty,
        try WindowRecovery.resolve(process, selected: nil) == .reopen
      else { throw Refusal.stale }
      return .reopen
    }
    guard let identity = windows[target] else { throw Refusal.stale }
    let minimized = minimizedTargets.contains(target)
    try identity.checkState(minimized: minimized)
    let app = try process.validate()
    guard let display = identity.pointerDisplay, display == PointerDisplay(identity.rect),
      let listed = identity.placement, (listed.state == "hidden") == app.isHidden
    else { throw Refusal.stale }
    if action == "show" && app.isHidden && !minimized {
      guard try WindowRecovery.resolve(process, selected: identity) == .unhide else { throw Refusal.stale }
      return .unhide
    }
    try demand(!app.isHidden && !PixelControl.sensitive(identity.title))
    let root = AXUIElementCreateApplication(process.pid)
    guard let front = NSWorkspace.shared.frontmostApplication,
      app.isActive == (front == app)
    else { throw Refusal.unavailable }
    let focused = root.element(kAXFocusedWindowAttribute)
    if action == "activate" {
      guard let focused, focused.belongs(to: process.pid) else { throw Refusal.ambiguous }
      if !CFEqual(focused, identity.window.ax) {
        try WindowRef(owner: process, ax: focused).validate()
      }
    }
    let multiple = action == "activate" && windows.count > 1
    if multiple {
      guard try activationTarget(deadline: deadline) == target else { throw Refusal.stale }
    }
    var restore: WindowOperation?
    var onCurrentSpace = false
    if action == "show" && minimized {
      guard listed.state == "minimized", !app.isActive,
        identity.window.ax.writable(kAXMinimizedAttribute) else { throw Refusal.forbidden }
      if identity.window.binding.number == nil {
        try WindowRecovery.checkRoots(root, pid: process.pid, expected: identity.window.ax)
      }
      restore = try identity.checkShowSpace(minimized: true)
    } else if !minimized, identity.screenID != nil {
      var current = identity
      let activating = action == "activate" && !app.isActive && !multiple
      guard try current.locate(after: identity, single: activating), let placement = current.placement,
        let id = placement.id
      else { throw Refusal.stale }
      if action == "show" {
        guard WindowSpace.read(id).satisfiesShow(listed: listed, current: placement,
          stageManager: WindowSpace.stageManager) else { throw Refusal.unavailable }
      } else if placement != listed { throw Refusal.stale }
      onCurrentSpace = true
    }
    if let layout = WindowLayout(rawValue: action) {
      try identity.checkPeers(root, activating: false, matchingScreen: true)
      try layout.resolve(identity, minimized: minimized, onCurrentSpace: onCurrentSpace)
      guard front == NSWorkspace.shared.frontmostApplication else { throw Refusal.stale }
      return layout.mechanism
    }
    let operation = try restore ?? WindowOperation.resolve(
      action, minimized: minimized, active: app.isActive,
      focused: focused.map { CFEqual($0, identity.window.ax) } == true,
      onCurrentSpace: onCurrentSpace)
    let single = (operation == .activate && !multiple) || (operation == .restore && identity.window.binding.number == nil)
    try identity.checkPeers(root, activating: single, matchingScreen: true)
    if operation == .raise {
      try demand(identity.window.ax.actions().contains(kAXRaiseAction))
    }
    guard front == NSWorkspace.shared.frontmostApplication else { throw Refusal.stale }
    if action == "activate", let focused, !root.same(kAXFocusedWindowAttribute, focused) {
      throw Refusal.stale
    }
    return operation
  }

  func performWindowAction(
    _ plan: WindowCommand, actionID: String, activity: Int, attempt: WindowAttempt,
    named: NamedLayout? = nil, checkShow: (WindowAttempt) throws -> Void
  ) throws {
    if let recovery = WindowRecovery(rawValue: plan.mechanism.rawValue) {
      guard try windowOperation(plan.action, target: plan.target, deadline: plan.deadline) == plan.mechanism else {
        throw Refusal.stale
      }
      let rebound = try recovery.perform(
        desktop: self, target: plan.target, selected: windows[plan.target], lease: plan.lease, epoch: plan.epoch,
        action: actionID, activity: activity, deadline: plan.deadline, attempt: attempt, checkShow: checkShow)
      attempt.receiver = rebound.receiver
      return
    }
    guard let identity = windows[plan.target] else { throw Refusal.stale }
    let app = try process.validate()
    guard let front = NSWorkspace.shared.frontmostApplication else { throw Refusal.unavailable }
    let root = AXUIElementCreateApplication(process.pid)
    let elsewhere = plan.mechanism == .restoreElsewhere
    let originalSpaces = elsewhere ? identity.catalogID.flatMap(WindowSpace.remoteSpaces(of:)) : nil
    if elsewhere && originalSpaces == nil { throw BackgroundRestoreUnavailable() }
    var priorFocus: AXUIElement?
    func check() throws {
      try Task.checkCancellation()
      try access.checkDispatch(plan.lease, epoch: plan.epoch, action: actionID, activity: activity)
      guard plan.deadline > .now, desktopAvailable(), Permissions.accessibilityGranted,
        process.isCurrent else { throw Refusal.stale }
      if plan.mechanism == .restore || elsewhere {
        try checkShow(attempt)
        guard let current = NSWorkspace.shared.frontmostApplication else { throw Refusal.unavailable }
        guard current == front, !app.isActive else {
          attempt.focusChanged = true
          throw Refusal.unconfirmed
        }
      }
    }
    func beforeSend() throws {
      try check()
      guard try windowOperation(plan.action, target: plan.target, deadline: plan.deadline) == plan.mechanism,
        front == NSWorkspace.shared.frontmostApplication
      else { throw Refusal.stale }
      if let originalSpaces, identity.catalogID.flatMap(WindowSpace.remoteSpaces(of:)) != originalSpaces {
        throw Refusal.stale
      }
      if plan.mechanism == .raise {
        guard let previous = root.element(kAXFocusedWindowAttribute),
          previous.belongs(to: process.pid), !CFEqual(previous, identity.window.ax)
        else { throw Refusal.stale }
        priorFocus = previous
      }
      try named?.verify()
      try check()
      if access.windowActivity != nil, !InputAdmission(plan.mechanism).ready { throw InputYield() }
      attempt.dispatched = nil
      access.windowActivity?.didDispatch(plan.target)
    }
    if let layout = WindowLayout(rawValue: plan.action) {
      try performLayout(layout, plan: plan, identity: identity, root: root, front: front,
        attempt: attempt, check: check, beforeSend: beforeSend)
      return
    }
    // Even a lost reply can mean the layout changed. Require listWindows
    // again, including for siblings whose observations may now be stale.
    defer { if attempt.dispatched != false { invalidateWindows() } }
    switch plan.mechanism {
    case .restore, .restoreElsewhere:
      try identity.window.ax.write(kAXMinimizedAttribute, kCFBooleanFalse, beforeSend: beforeSend)
    case .raise:
      try beforeSend()
      guard try identity.window.ax.sendAXAction(kAXRaiseAction) == .success
      else { throw Refusal.unconfirmed }
    case .activate:
      try beforeSend()
      guard app.activate(options: []) else { throw Refusal.unconfirmed }
    case .satisfied, .unhide, .reopen, .move, .resize, .zoom, .minimize, .restoreSelected, .close:
      throw Refusal.stale
    }
    attempt.dispatched = true
    if plan.mechanism == .restore || elsewhere {
      try WindowOperation.awaitRestoration(check: check) {
        try identity.window.ax.checkedRead(kAXMinimizedAttribute) as? Bool
      }
      let result: WindowRecovery.Readback = try WindowRecovery.landing(check: check, read: {
        guard !app.isHidden else { throw Refusal.stale }
        if elsewhere {
          guard let id = identity.catalogID, identity.window.binding.number == id,
            identity.window.numberIsCurrent else { throw Refusal.stale }
          let space = WindowSpace.read(id)
          guard space.current == false, WindowSpace.remoteSpaces(of: id) == originalSpaces
          else { throw Refusal.unconfirmed }
          // Dock animation may outlive AXMinimized. Poll only the original ID.
          guard space.orderedIn == true else { return nil }
          let rebound = try WindowIdentity(identity.window, catalogID: id)
          guard rebound.sample == identity.sample else { throw Refusal.stale }
          _ = try rebound.verifyOtherSpace()
          return WindowRecovery.Readback(window: rebound, receiver: root.same(kAXFocusedWindowAttribute, rebound.window.ax))
        }
        return try WindowRecovery.Readback.sample(identity.window, root: root,
          previous: identity, single: false)
      })
      attempt.onCurrentSpace = !elsewhere
      attempt.feedback = result.window
      try check()
      attempt.receiver = result.receiver
      attempt.focusChanged = false
      return
    }
    // AppKit can acknowledge activation before focus moves. Wait only while
    // the old receiver is unchanged. Never raise again or switch mechanism.
    for _ in 0..<6 {
      try check()
      guard NSWorkspace.shared.frontmostApplication == front else { break }
      if let priorFocus, !root.same(kAXFocusedWindowAttribute, priorFocus) { break }
      Thread.sleep(forTimeInterval: 0.04)
    }
    try check()
    guard let after = NSWorkspace.shared.frontmostApplication else { throw Refusal.unconfirmed }
    // Only inspect the selected app's AX focus.
    if front != after {
      attempt.focusChanged = true
    } else if let priorFocus, let focused = root.element(kAXFocusedWindowAttribute) {
      attempt.focusChanged = !CFEqual(priorFocus, focused)
    }
    var rebound = try WindowIdentity(identity.window)
    try rebound.check()
    let single = plan.mechanism == .activate && windows.count == 1
    if plan.mechanism == .activate && !single {
      try checkShowMembers(showSample(showContext()), deadline: plan.deadline)
    }
    try rebound.checkPeers(root, activating: single, matchingScreen: true)
    guard !app.isHidden, try rebound.locate(after: identity, single: single)
    else { throw Refusal.unconfirmed }
    attempt.onCurrentSpace = true
    if let receiver = root.element(kAXFocusedWindowAttribute), receiver.belongs(to: process.pid) {
      attempt.receiver = receiver == rebound.window.ax
    }
    guard after == NSWorkspace.shared.frontmostApplication, desktopAvailable(),
      Permissions.accessibilityGranted,
      try process.validate().isActive == (after == app),
      after == app && root.same(kAXFocusedWindowAttribute, rebound.window.ax)
    else { throw Refusal.unconfirmed }
    try check()
    attempt.feedback = rebound
  }
}
