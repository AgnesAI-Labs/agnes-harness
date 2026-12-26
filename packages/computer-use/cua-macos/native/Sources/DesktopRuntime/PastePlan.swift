import AppKit

// The menu belongs to the receiving app. The frontmost app and real
// pointer belong to the user and must stay unchanged across the command.
struct PasteMenuState: Equatable {
  let pid: pid_t
  let launched: UInt64
  let point: CGPoint

  static func current() -> Self? {
    guard let front = NSWorkspace.shared.frontmostApplication,
      let started = ProcessRef.started(front.processIdentifier),
      let point = CGEvent(source: nil)?.location, point.x.isFinite, point.y.isFinite,
      front == NSWorkspace.shared.frontmostApplication else { return nil }
    return .init(pid: front.processIdentifier, launched: started, point: point)
  }

  func perform<Node>(_ item: Node, current: () -> Self?, ready: () -> Bool,
    owned: () -> Bool, press: (Node) -> AXError
  ) -> KeyGuardian.Result {
    // Sampling the foreground can outlive the earlier ownership acknowledgement.
    // The watcher can also block, so bracket its reply with the same foreground check.
    guard ready(), current() == self, owned(), current() == self else { return .refused }
    guard press(item) == .success, current() == self else { return .interrupted }
    return .completed
  }
}

private enum PasteRoute: Equatable {
  case key(CGKeyCode)
  case menu(AXUIElement, PasteMenuState)

  func unchanged(_ pid: pid_t) -> Bool {
    switch self {
    case .key: return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
    case .menu(_, let state): return PasteMenuState.current() == state
    }
  }
}

extension Observation {
  // A writable field by itself says nothing about submission. Restrict the
  // signed local-document choice to a verified new editor or an unambiguous
  // file document. Never interpret a label as proof of a local draft.
  fileprivate func pasteRoute(_ el: ElementState, activity: Int, menu: Bool,
    budget: AXReadBudget
  ) throws -> PasteRoute {
    let control = el.control
    let owner = control.window.owner
    guard allowsPaste, submission == nil, control.role == kAXTextAreaRole, el.text?.purpose != nil,
      control.window.binding == window.window.binding, visual == nil,
      el.insertionPoint != nil, el.insertionPoint == control.insertionPoint,
      context.window == control.window.ax, context.focus == control.node,
      control.node.read(kAXFocusedAttribute) as? Bool == true, !control.window.readOnly
    else { throw Refusal.unavailable }
    if restrictedWrite {
      guard let editor, editor.matches(el, revision), editor.current(activity) else {
        throw Refusal.stale
      }
    } else {
      // A second editor or submit control can appear outside the original
      // path. Only known window chrome is exempt from the button veto.
      let latest = try control.window.snapshotResult(depth: depth, limit: limit, readBudget: budget)
      guard latest.complete, latest.controls.map(\.identity) == elements.map({ $0.control.identity })
      else { throw Refusal.stale }
      let roles = latest.controls.compactMap { item -> String? in
        if item.role == kAXButtonRole, let role = try? item.node.subrole(),
          [kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole,
            kAXFullScreenButtonSubrole].contains(role) { return nil }
        return item.role
      }
      guard DocumentNavigation.accepts(el.text?.document, roles: roles) else { throw Refusal.forbidden }
    }
    try context.check(control.window)
    let keyboard = try KeyboardPlan(nil, el, self)
    if menu {
      guard let front = PasteMenuState.current() else { throw Refusal.unavailable }
      let scope = try control.window.validateTreeRoot(includeMenus: true, budget: budget)
      let item = try scope.pressableCommand("v", in: control.window, budget: budget)
      guard try control.window.validateTreeRoot(includeMenus: true, budget: budget) == scope,
        PasteMenuState.current() == front else { throw Refusal.stale }
      try context.check(control.window)
      try el.validate(editing: true)
      try budget.spend(0)
      return .menu(item, front)
    }
    guard try owner.validate().isActive,
      NSWorkspace.shared.frontmostApplication?.processIdentifier == owner.pid,
      try WindowLayer.visibility(WindowLayer.current(), pid: owner.pid, bounds: window.rect) == .visible,
      CGPreflightPostEventAccess() else { throw Refusal.unavailable }
    let code = try keyboard.layout.commandCode("v")
    try KeyboardPlan.released(code)
    return .key(code)
  }
}

extension InputContext {
  func paste(
    _ content: String, into el: ElementState, action id: String,
    menu: Bool, validate: () throws -> Void
  ) throws -> KeyGuardian.Result {
    guard !Thread.isMainThread, mechanism == "NSPasteboard", let value = el.value,
      let text = el.text, let selection = text.selection, !text.unicodeOnly,
      let marker = fence.pressMarker, let source = observation.inputSource
    else { throw Refusal.forbidden }
    let plan = try PastePlan(inserting: content, into: (value, text.document, selection),
      edit: text.purpose, created: observation.requiresCreatedEditor)
    let owner = KeyGuardian.Owner(lease: lease, action: id, epoch: epoch)
    let target = el.control.window.owner
    let live = {
      !Task.isCancelled && deadline > .now && target.isCurrent && fence.holding(owner, activity: activity)
    }
    guard live() else { return .refused }
    let budget = AXReadBudget(recoveryCalls: observation.limit, deadline: deadline) {
      guard live() else { throw Refusal.stale }
    }
    func resolve() throws -> PasteRoute {
      try observation.pasteRoute(el, activity: activity, menu: menu, budget: budget)
    }
    let route = try resolve()
    guard live(), Clipboard.permitted else { return .refused }
    let clipboard = try ClipboardWatch.start()
    clipboard.expire(at: deadline)
    func current() -> Bool {
      guard live() else { return false }
      if !route.unchanged(target.pid) {
        fence.takeover()
        return false
      }
      return live()
    }
    func verifyRoute() throws {
      try validate()
      // Watcher startup, materialization and key preparation can each
      // outlive the original menu, receiver or foreground evidence.
      guard try resolve() == route, Clipboard.permitted, desktopAvailable(),
        Permissions.accessibilityGranted, current() else { throw Refusal.stale }
      try source.requireSame(KeyboardSource.current())
    }
    return plan.run(deadline: deadline, live: current, validate: verifyRoute, publish: { payload, check, willPublish in
      // The signed watcher protocol has no HTML grant or rich readback.
      guard payload.style == nil else { throw Refusal.forbidden }
      try clipboard.begin(payload.text, willPublish: willPublish, validate: check)
    }, owned: clipboard.owned, send: { until in
      clipboard.expire(at: until)
      func ready() -> Bool {
        guard .now < until, (try? validate()) != nil,
          (try? observation.context.check(el.control.window, receiver: el.control.node)) != nil,
          el.control.node.read(kAXFocusedAttribute) as? Bool == true,
          (try? KeyboardSource.current()) == source, Clipboard.permitted,
          desktopAvailable(), Permissions.accessibilityGranted, current() else { return false }
        if case .menu(let item, _) = route {
          guard item.belongs(to: target.pid), item.enabled(for: kAXMenuItemRole),
            (try? KeyboardPlan.released(nil)) != nil else { return false }
        }
        return .now < until && clipboard.owned() && current() && .now < until
      }
      if case .menu(let item, let front) = route {
        return front.perform(item, current: {
          let state = PasteMenuState.current()
          if state != front { fence.takeover() }
          return live() && .now < until ? state : nil
        }, ready: ready, owned: { clipboard.owned() && live() && .now < until },
          press: { item in
            AXMessaging.$deadline.withValue(until) { (try? item.sendAXAction(kAXPressAction)) ?? .failure }
          })
      }
      guard case .key(let code) = route else { return .refused }
      return try KeyStroke(code: code, flags: .maskCommand).send(
        to: target, in: fence, owner: owner, marker: marker,
        alive: { live() && .now < until }, ready: ready)
    }, read: { until in
      guard Clipboard.permitted, desktopAvailable(), Permissions.accessibilityGranted,
        current(), .now < until else { throw Refusal.stale }
      try source.requireSame(KeyboardSource.current())
      try observation.window.check()
      let readBudget = AXReadBudget(recoveryCalls: observation.limit, deadline: until, check: budget.check)
      try observation.checkTreePath(el, budget: readBudget)
      try observation.context.check(el.control.window, receiver: el.control.node)
      try readBudget.spend(0)
      let after = ElementState(el.control)
      guard let text = after.text, let value = after.value, let selection = text.selection,
        CFEqual(text.window, el.control.window.ax), CFEqual(text.focus, el.control.node),
        el.control.node.same(kAXWindowAttribute, el.control.window.ax),
        el.control.node.read(kAXRoleAttribute) as? String == kAXTextAreaRole,
        el.control.node.read(kAXFocusedAttribute) as? Bool == true,
        after.rawLabel.map({ Array($0.utf16) }) == el.rawLabel.map({ Array($0.utf16) }),
        after.frame == el.frame, current()
      else { throw Refusal.stale }
      try readBudget.spend(0)
      try observation.context.check(el.control.window, receiver: el.control.node)
      return .init(state: (value, text.document, selection), format: .text)
    }, finish: clipboard.finish, takeover: fence.takeover, isolate: fence.invalidate).result
  }
}

struct PastePlan {
  enum Purpose { case insert, replaceSelection }
  enum Format: Equatable {
    case text
    // Only a receiver that verifies the entire run and unchanged surrounding
    // attributes can supply this evidence. Clipboard bytes are not evidence.
    case styled(Clipboard.Payload.Style, NSRange)
  }
  struct Readback {
    let state: TextWrite.SelectionState
    let format: Format
  }

  private let payload: Clipboard.Payload
  private let original: TextWrite.SelectionState
  private let expected: String
  private let caret: NSRange
  private let format: Format

  // The live request supplies a literal and a collapsed selection only.
  // AX editability is receiver evidence, never a grant to replace a range.
  init(inserting content: String, into original: TextWrite.SelectionState, edit: String?, created: Bool) throws {
    guard edit == (original.value.isEmpty ? "setValue" : "typeText"),
      original.document?.isEmpty == false || (created && original.value.isEmpty)
    else { throw Refusal.forbidden }
    try self.init(.init(text: content), replacing: original, purpose: .insert)
  }

  init(_ payload: Clipboard.Payload, replacing original: TextWrite.SelectionState,
    purpose: Purpose, verifiesHTML: Bool = false
  ) throws {
    let selection = original.selection
    guard original.value.utf8.count <= 65536, payload.style == nil || verifiesHTML else {
      throw Refusal.forbidden
    }
    // The existing insert route can also prove identity via a created editor.
    // No such fallback is accepted for selection replacement or HTML.
    if purpose == .replaceSelection || payload.style != nil {
      guard original.document?.isEmpty == false else { throw Refusal.forbidden }
    }
    let inserted = NSRange(location: selection.location, length: payload.text.utf16.count)
    switch purpose {
    case .insert:
      guard selection.length == 0 else { throw Refusal.forbidden }
      expected = try TextWrite.inserting(payload.text, into: original.value, at: selection.location, multiline: true)
    case .replaceSelection:
      guard selection.length > 0 else { throw Refusal.forbidden }
      _ = try TextWrite.range(CFRange(location: selection.location, length: selection.length), in: original.value)
      let result = (original.value as NSString).replacingCharacters(in: selection, with: payload.text)
      guard result.utf8.count <= 65536, !TextWrite.matches(result, original.value)
      else { throw Refusal.forbidden }
      _ = try TextWrite.range(CFRange(location: inserted.location, length: inserted.length), in: result)
      expected = result
    }
    self.payload = payload
    self.original = original
    caret = NSRange(location: NSMaxRange(inserted), length: 0)
    format = payload.style.map { .styled($0, inserted) } ?? .text
  }

  private func confirmed(_ sample: Readback?) throws -> Bool {
    guard let sample else { return false }
    let state = sample.state
    guard state.document == original.document else { throw Refusal.stale }
    if state.selection == original.selection, TextWrite.matches(state.value, original.value) {
      return false
    }
    guard state.selection == caret, TextWrite.matches(state.value, expected), sample.format == format
    else { throw Refusal.unconfirmed }
    return true
  }

  enum Publication { case notPublished, unconfirmed, published }

  // The editor, the key pair and the clipboard owner acknowledge different
  // facts. Keep them separate even when the caller needs a single outcome.
  struct Receipt {
    let publication: Publication
    let dispatch: KeyGuardian.Result
    let consumption: KeyGuardian.Result?
    let cleanup: Clipboard.Cleanup
    let validAfterCleanup: Bool

    var result: KeyGuardian.Result {
      if cleanup == .failed || dispatch == .isolated { return .isolated }
      guard publication != .notPublished else { return .refused }
      // Even a refused key pair follows an observable temporary publication.
      guard cleanup == .restored, consumption == .completed, validAfterCleanup else { return .interrupted }
      return .completed
    }
  }

  func run(
    deadline: ContinuousClock.Instant, clock: PasteConsumption.Clock = .init(),
    live: () -> Bool, validate: () throws -> Void,
    publish: (Clipboard.Payload, _ check: () throws -> Void, _ willPublish: () -> Void) throws -> Void,
    owned: () -> Bool,
    send: (ContinuousClock.Instant) throws -> KeyGuardian.Result,
    read: (ContinuousClock.Instant) throws -> Readback?,
    finish: () -> Clipboard.Cleanup, takeover: () -> Void, isolate: () -> Void
  ) -> Receipt {
    func current() -> Bool {
      !Task.isCancelled && clock.now() < deadline && live() && !Task.isCancelled && clock.now() < deadline
    }
    func stillOwned() -> Bool {
      // A watcher reply can arrive after lease revocation or user input.
      current() && owned() && current()
    }
    var publication = Publication.notPublished
    let dispatch: KeyGuardian.Result
    var until = deadline
    do {
      guard current() else { throw Refusal.forbidden }
      // Backup failure precedes the clear grant. From the moment the
      // executor tries to send that grant, a lost reply is inconclusive.
      try withoutActuallyEscaping(publish) { begin in
        try begin(payload, {
          guard current() else { throw Refusal.stale }
          try validate()
          guard current() else { throw Refusal.stale }
        }, { publication = .unconfirmed })
      }
      publication = .published
      guard stillOwned() else { throw Refusal.stale }
      try validate()
      guard stillOwned() else { throw Refusal.stale }
      until = min(deadline, clock.now() + .seconds(1))
      dispatch = try send(until)
    } catch {
      // KeyStroke throws only during preparation. After a down it returns
      // a delivery result, including any release failure.
      dispatch = .refused
    }
    let consumption = dispatch == .completed
      ? PasteConsumption.wait(deadline: until, clock: clock, limit: .seconds(1),
        live: stillOwned, read: { try confirmed(read(until)) })
      : nil
    // Always settle, even after cancellation or lost ownership. Only the
    // watcher can compare generation, marker and bytes just before restore.
    let cleanup = finish()
    switch cleanup {
    case .failed: isolate()
    case .superseded: takeover()
    case .restored: break
    }
    return Receipt(publication: publication, dispatch: dispatch, consumption: consumption,
      cleanup: cleanup, validAfterCleanup: cleanup == .restored && consumption == .completed && current())
  }
}

// This phase has no dispatch callback. A timeout, lost ownership or
// revocation leaves the original write unresolved.
enum PasteConsumption {
  struct Clock {
    var now: () -> ContinuousClock.Instant = { .now }
    var pause: (Duration) -> Void = {
      Thread.sleep(forTimeInterval: Double($0.components.seconds) + Double($0.components.attoseconds) / 1e18)
    }
  }

  static func wait(
    deadline: ContinuousClock.Instant, clock: Clock = .init(), limit: Duration = .milliseconds(500),
    live: () -> Bool, read: () throws -> Bool
  ) -> KeyGuardian.Result {
    let until = min(deadline, clock.now() + limit)
    func current() -> Bool {
      !Task.isCancelled && clock.now() < until && live() && !Task.isCancelled && clock.now() < until
    }
    while current() {
      do {
        if try read() { return current() ? .completed : .interrupted }
      } catch { break }
      let remaining = clock.now().duration(to: until)
      guard remaining > .zero, !Task.isCancelled else { break }
      clock.pause(min(.milliseconds(15), remaining))
    }
    return .interrupted
  }
}
