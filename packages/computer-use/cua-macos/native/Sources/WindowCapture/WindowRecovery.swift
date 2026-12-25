import AppKit
import Carbon
import OSLog

// One on-screen CG match alone is insufficient. A different AX window with
// the same bounds may be off-Space or parked by Stage Manager. Neither the
// current Space number nor shelf membership is asserted from absence.
struct WindowPlacement: Equatable {
  let state: String
  var id: CGWindowID?

  init(
    hidden: Bool, minimized: Bool, pid: pid_t, bounds: CGRect, index: Int,
    peers: [CGRect?], layers: [WindowLayer]?, singleDisplay: Bool = true
  ) {
    if hidden { state = "hidden"; return }
    if minimized { state = "minimized"; return }
    guard singleDisplay, peers.indices.contains(index), peers[index] == bounds,
      peers.allSatisfy({ $0?.isFiniteRect == true && $0?.isEmpty == false }),
      peers.filter({ $0 == bounds }).count == 1,
      let layers, let match = layers.first(where: {
        $0.pid == pid && $0.layer == 0 && $0.bounds == bounds
      }), match.id != kCGNullWindowID, layers.filter({ $0.id == match.id }).count == 1
    else { state = "unknown"; return }
    let visibility = WindowLayer.visibility(layers, pid: pid, bounds: bounds, id: match.id)
    state = visibility.rawValue
    if visibility != .unknown { id = match.id }
  }
}

// This is an instance-level L3 dispatch. A window-specific AXMinimized
// plan cannot turn into an application-wide unhide or a reopen.
enum WindowRecovery: String {
  case unhide = "NSRunningApplication.unhide"
  case reopen = "kAEReopenApplication"

  static func select(
    hidden: Bool, active: Bool, windowCount: Int, exact: Bool, minimized: Bool,
    hasWindowLayer: Bool
  ) throws -> Self {
    guard !active, !minimized else { throw Refusal.forbidden }
    if hidden && exact && windowCount == 1 { return .unhide }
    if !hidden && !exact && windowCount == 0 && !hasWindowLayer { return .reopen }
    throw Refusal.ambiguous
  }

  // Never fall back to opening a bundle by URL if the selected process exits.
  struct AutomationRequired: Error {}

  private static func event(_ pid: pid_t, requestPermission: Bool) throws -> NSAppleEventDescriptor {
    let target = NSAppleEventDescriptor(processIdentifier: pid)
    let suite = AEEventClass(kCoreEventClass)
    let reopen = AEEventID(kAEReopenApplication)
    guard AEDeterminePermissionToAutomateTarget(target.aeDesc, suite, reopen, requestPermission) == noErr
    else { throw AutomationRequired() }
    return NSAppleEventDescriptor(
      eventClass: suite, eventID: reopen, targetDescriptor: target,
      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
  }

  static func resolve(_ owner: ProcessRef, selected: WindowIdentity?) throws -> Self {
    try prepare(owner, selected: selected).route
  }

  // Reopen needs an empty inventory. Unhide and an unnumbered restore
  // need the exact sole window. Other roots may veto, never grant access.
  static func checkRoots<Node>(_ sources: AXRootSources<Node>, expected: Node?,
    ownedRole: (Node) throws -> String?) throws {
    guard sources.windows == (expected.map { [$0] } ?? []) else { throw Refusal.ambiguous }
    guard sources.focused.map(sources.windows.contains) != false,
      try sources.windows.allSatisfy({ try ownedRole($0) == kAXWindowRole })
    else { throw Refusal.stale }
    let all = try sources.documents { node in
      guard let role = try ownedRole(node), !role.isEmpty, role != kAXSheetRole
      else { throw Refusal.stale }
      return role
    }
    guard all == sources.windows else { throw Refusal.ambiguous }
  }

  static func checkRoots(_ root: AXUIElement, pid: pid_t, windows: [AXUIElement]? = nil,
    expected: AXUIElement?, budget: AXReadBudget = AXReadBudget()) throws {
    try checkRoots(root.rootSources(windows: windows, budget: budget), expected: expected) {
      try $0.ownedRole(pid: pid, budget: budget)
    }
  }

  static func prepare(_ owner: ProcessRef, selected: WindowIdentity?, requestPermission: Bool = false) throws
    -> (route: Self, event: NSAppleEventDescriptor?)
  {
    let app = try owner.validate()
    let root = AXUIElementCreateApplication(owner.pid)
    guard let peers = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
      let front = NSWorkspace.shared.frontmostApplication, front != app
    else { throw Refusal.unavailable }
    try checkRoots(root, pid: owner.pid, windows: peers, expected: selected?.window.ax)
    if let selected {
      guard selected.placement?.state == "hidden", let display = selected.pointerDisplay,
        display == PointerDisplay(selected.rect), selected.window.owner.pid == owner.pid,
        selected.window.owner.launched == owner.launched,
        !PixelControl.sensitive(selected.title)
      else { throw Refusal.forbidden }
      try selected.check()
      try selected.checkPeers(root, activating: true)
      try selected.checkShowSpace()
      try WindowLayer.checkSingle(WindowLayer.current(includingOffscreenFor: owner.pid),
        pid: owner.pid, bounds: selected.rect, id: selected.catalogID)
    }
    // AX can omit a parked document. A conflicting WindowServer row vetoes reopen.
    let conflict = try selected == nil && WindowLayer.vetoesReopen(
      WindowLayer.current(includingOffscreenFor: owner.pid), pid: owner.pid)
    let route = try select(
      hidden: app.isHidden, active: app.isActive, windowCount: peers.count,
      exact: selected != nil, minimized: false, hasWindowLayer: conflict)
    return (route, route == .reopen ? try event(owner.pid, requestPermission: requestPermission) : nil)
  }

  // Wait only for readback. A successful send, ambiguous delivery and a
  // lost receiver all retire the old targets. A later list must issue new ones.
  static func once<Result: Equatable>(
    attempt: WindowAttempt, check: () throws -> Void, invalidate: () -> Void,
    sameTarget: (Result, Result) -> Bool = (==),
    send: () throws -> Void, read: () throws -> Result?, verify: (Result) throws -> Void = { _ in },
    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.05) }
  ) throws -> Result {
    guard attempt.dispatched == false else { throw Refusal.stale }
    try check()
    attempt.dispatched = nil
    defer { invalidate() }
    try send()
    attempt.dispatched = true
    let result = try landing(check: check, sameTarget: sameTarget, read: read, pause: pause)
    // Invalidation publishes an empty selection. Finish the live lease
    // check first, including for reopen where there was no selected token.
    try verify(result)
    return result
  }

  // Pin the first complete result, even across gaps. Require two consecutive
  // observations, never settling on a replacement after a transient window.
  static func landing<Result: Equatable>(
    check: () throws -> Void, sameTarget: (Result, Result) -> Bool = (==), read: () throws -> Result?,
    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.05) },
    now: () -> ContinuousClock.Instant = { .now }
  ) throws -> Result {
    let end = now() + .seconds(1)
    var pinned: Result?
    var previous: Result?
    for i in 0..<20 {
      guard now() < end else { break }
      let result: Result?
      do {
        try check()
        guard now() < end else { break }
        result = try read()
        try check()
      } catch is AXReadPending {
        // Only after a signed dispatch, before the first AX receiver. A gap
        // cannot count as a sample or authorize another send.
        previous = nil
        if i < 19 && now() < end { pause() }
        continue
      }
      guard now() < end else { break }
      if let result {
        if let pinned {
          guard sameTarget(pinned, result) else { throw Refusal.stale }
        } else { pinned = result }
        if previous == result { return result }
      }
      previous = result
      if i < 19 { pause() }
    }
    throw Refusal.unconfirmed
  }

  struct Readback: Equatable {
    static func == (lhs: Self, rhs: Self) -> Bool {
      let a = lhs.window, b = rhs.window
      return a.window.owner.pid == b.window.owner.pid && a.window.owner.launched == b.window.owner.launched
        && a.window.ax == b.window.ax && a.title == b.title && a.rect == b.rect
        && a.pointerDisplay == b.pointerDisplay && a.placement == b.placement
        && lhs.receiver == rhs.receiver
    }

    let window: WindowIdentity
    // A background app can have a local AX receiver without becoming frontmost.
    let receiver: Bool?

    static func sample(
      _ ref: WindowRef, root: AXUIElement, previous: WindowIdentity?, single: Bool
    ) throws -> Self? {
      var rebound = try WindowIdentity(ref)
      try rebound.check()
      try rebound.checkPeers(root, activating: single, matchingScreen: true)
      guard !PixelControl.sensitive(rebound.title) else { throw Refusal.stale }
      guard try rebound.locate(after: previous, single: single) else { return nil }
      let receiver = root.element(kAXFocusedWindowAttribute)
      return Self(window: rebound, receiver: receiver.flatMap {
        $0.belongs(to: ref.owner.pid) ? $0 == ref.ax : nil
      })
    }
  }

  // Called inside the signed plan's dispatch slot, on the AX worker.
  func perform(
    desktop: Desktop, target: String, selected: WindowIdentity?, lease: String, epoch: Int,
    action: String, activity: Int, deadline: ContinuousClock.Instant, attempt: WindowAttempt,
    checkShow: (WindowAttempt) throws -> Void
  ) throws -> Readback {
    // Keep diagnostics local and free of identifiers and window content.
    enum Phase: String { case admission, focus, dispatch, roots, window, feedback, stability }
    var phase = Phase.admission
    defer {
      if attempt.dispatched != false && attempt.onCurrentSpace != true {
        Logger(subsystem: "ai.agnes.computer-use", category: "input")
          .error("windowRecovery failed stage=\(phase.rawValue, privacy: .public)")
      }
    }
    let owner = desktop.process
    guard desktop.authorizedDesktop, !desktop.ownedSample else { throw Refusal.forbidden }
    let app = try owner.validate()
    let root = AXUIElementCreateApplication(owner.pid)
    func validate() throws {
      try Task.checkCancellation()
      if desktop.access.windowActivity != nil, attempt.dispatched == false,
        !InputAdmission.show.ready { throw InputYield() }
      try desktop.access.checkDispatch(lease, epoch: epoch, action: action, activity: activity)
      phase = attempt.feedback == nil ? .focus : .feedback
      try checkShow(attempt)
      guard .now < deadline, desktopAvailable(), Permissions.accessibilityGranted else {
        throw Refusal.stale
      }
      _ = try owner.validate()
      phase = .stability
      // checkShow pins the front process, receiver and Spaces together.
      // A second foreground read here could race the first AX publication.
    }
    try validate()
    let (route, event) = try Self.prepare(owner, selected: selected)
    guard route == self else { throw Refusal.stale }
    if desktop.access.windowActivity == nil && !ActivityTracker.idle { throw InputYield() }
    var firstWindow = selected?.window.ax
    // A new window can change its title and placement during creation. Pin
    // identity across those changes and still require two identical samples.
    func sameTarget(_ first: Readback, _ next: Readback) -> Bool {
      guard self == .reopen else { return first == next }
      let a = first.window, b = next.window
      return a.window.binding == b.window.binding && a.screenID != nil && a.screenID == b.screenID
        && a.pointerDisplay == b.pointerDisplay
    }
    let result: Readback = try Self.once(attempt: attempt, check: validate,
      invalidate: desktop.invalidateWindows, sameTarget: sameTarget) {
      phase = .dispatch
      if let event {
        _ = try event.sendEvent(options: [.neverInteract, .noReply], timeout: 0)
      } else {
        desktop.access.windowActivity?.didDispatch(target)
        guard app.unhide() else { throw Refusal.unconfirmed }
      }
    } read: {
      phase = .roots
      guard !app.isHidden else { return nil }
      guard let peers = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement]
      else { throw Refusal.unavailable }
      if peers.isEmpty { return nil }
      guard peers.count == 1, let ax = peers.first, ax.belongs(to: owner.pid),
        firstWindow == nil || firstWindow == ax else { throw Refusal.ambiguous }
      firstWindow = ax
      try Self.checkRoots(root, pid: owner.pid, windows: peers, expected: ax,
        budget: AXReadBudget(deadline: deadline))
      phase = .window
      let sample = try Readback.sample(selected?.window ?? WindowRef(owner: owner, ax: ax), root: root,
        previous: selected, single: true)
      if attempt.focusChanged == true && sample?.receiver != true { return nil }
      return sample
    } verify: { landed in
      phase = .feedback
      attempt.feedback = landed.window
      try validate()
    }
    attempt.onCurrentSpace = true
    if attempt.focusChanged == nil { attempt.focusChanged = false }
    return result
  }
}

extension WindowIdentity {
  // Caller has verified the AX element and ruled out same-bounds peers.
  mutating func locate(after previous: WindowIdentity?, single: Bool = false) throws -> Bool {
    guard let pointerDisplay, pointerDisplay == PointerDisplay(rect) else { throw Refusal.stale }
    if let previous {
      guard previous.window.ax == window.ax, previous.title == title,
        previous.pointerDisplay == pointerDisplay else { throw Refusal.stale }
    }
    let pid = window.owner.pid
    guard let layers = try? WindowLayer.current(includingOffscreenFor: pid) else { return false }
    let match = try WindowPlacement(
      hidden: window.owner.validate().isHidden, minimized: false, pid: pid, bounds: rect,
      index: 0, peers: [rect], layers: layers)
    guard let id = match.id else { return false }
    if let expected = previous?.screenID ?? previous?.priorID, id != expected {
      throw Refusal.stale
    }
    if single { try WindowLayer.checkSingle(layers, pid: pid, bounds: rect, id: id) }
    placement = match
    return true
  }
}
