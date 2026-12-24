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
    press: (Node) -> AXError
  ) -> KeyGuardian.Result {
    guard ready(), current() == self else { return .refused }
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
      el.insertionPoint != nil, el.insertionPoint == control.insertionPoint,
      context.window == control.window.ax, context.focus == control.node,
      control.node.read(kAXFocusedAttribute) as? Bool == true, !control.window.readOnly
    else { throw Refusal.unavailable }
    if restrictedWrite {
      guard let editor, editor.matches(el, revision), editor.current(activity) else {
        throw Refusal.stale
      }
    } else {
      guard complete, let raw = el.text?.document,
        let url = URL(string: String(decoding: raw, as: UTF16.self)),
        url.isFileURL, (url.host ?? "").isEmpty, url.path.hasPrefix("/"),
        elements.filter({ $0.control.role == kAXTextAreaRole }).count == 1,
        !elements.contains(where: {
          [kAXTextFieldRole, "AXWebArea", kAXSheetRole].contains($0.control.role)
            || ($0.control.role == kAXButtonRole && $0.enabled
              && (try? $0.control.node.subrole()) == nil)
        })
      else { throw Refusal.forbidden }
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
    guard !Thread.isMainThread, let value = el.value, let caret = el.insertionPoint,
      let marker = fence.pressMarker
    else { throw Refusal.forbidden }
    let plan = try PastePlan(.init(text: content),
      replacing: (value, el.text?.document, NSRange(location: caret, length: 0)), purpose: .insert)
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
    guard live() else { return .refused }
    let clipboard = try ClipboardWatch.start()
    func current() -> Bool {
      guard live() else { return false }
      if case .menu = route, !route.unchanged(target.pid) {
        fence.takeover()
        return false
      }
      return live()
    }
    return plan.run(deadline: deadline, live: current, validate: {
      try validate()
      // Starting the watcher and materializing the backup can outlive the
      // original foreground, visibility and layout evidence.
      guard try resolve() == route else { throw Refusal.stale }
      guard Clipboard.permitted, live() else { throw Refusal.forbidden }
    }, publish: { payload, check in
      // The signed watcher protocol has no HTML grant or rich readback.
      guard payload.style == nil else { throw Refusal.forbidden }
      try clipboard.begin(payload.text, validate: check)
    }, owned: clipboard.owned, send: {
      if case .menu(let item, let front) = route {
        return front.perform(item, current: {
          let state = PasteMenuState.current()
          if state != front { fence.takeover() }
          return live() ? state : nil
        }, ready: {
          live() && Clipboard.permitted && desktopAvailable() && Permissions.probe().ready
            && (try? validate()) != nil && (try? KeyboardSource.current()) == observation.inputSource
            && (try? observation.context.check(el.control.window)) != nil && clipboard.owned() && live()
        }, press: { AXUIElementPerformAction($0, kAXPressAction as CFString) })
      }
      guard case .key(let code) = route else { return .refused }
      return try KeyStroke(code: code, flags: .maskCommand).send(
        to: target, in: fence, owner: owner, marker: marker,
        alive: live, ready: {
          Clipboard.permitted && target.isCurrent && desktopAvailable()
            && Permissions.probe().ready
            && NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid
            && (try? el.validate(editing: true)) != nil
            && el.control.node.read(kAXFocusedAttribute) as? Bool == true
            && (try? KeyboardLayout.current()) == observation.inputLayout && clipboard.owned()
        })
    }, read: {
      guard Clipboard.permitted, desktopAvailable(), Permissions.probe().ready,
        route.unchanged(target.pid),
        (try? observation.context.check(el.control.window)) != nil,
        (try? observation.window.check()) != nil, live()
      else { throw Refusal.stale }
      let after = ElementState(el.control)
      guard let text = after.text, let value = after.value, let selection = text.selection,
        CFEqual(text.window, el.control.window.ax), CFEqual(text.focus, el.control.node),
        el.control.node.same(kAXWindowAttribute, el.control.window.ax),
        route.unchanged(target.pid), live()
      else { throw Refusal.stale }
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
    publish: (Clipboard.Payload, _ check: () throws -> Void) throws -> Void, owned: () -> Bool,
    send: () throws -> KeyGuardian.Result, read: () throws -> Readback?,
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
    do {
      guard current() else { throw Refusal.forbidden }
      // Both checks in begin precede permission to clear. Once a check
      // returns, losing the subsequent acknowledgement leaves publication
      // uncertain. A refusal inside the check proves it never proceeded.
      publication = .unconfirmed
      try withoutActuallyEscaping(publish) { begin in
        try begin(payload) {
          publication = .notPublished
          guard current() else { throw Refusal.stale }
          try validate()
          guard current() else { throw Refusal.stale }
          publication = .unconfirmed
        }
      }
      publication = .published
      guard stillOwned() else { throw Refusal.stale }
      try validate()
      guard stillOwned() else { throw Refusal.stale }
      dispatch = try send()
    } catch {
      // A permission refusal from begin precedes the publish handshake.
      if publication == .unconfirmed && error as? Refusal == .forbidden { publication = .notPublished }
      // KeyStroke throws only during preparation. After a down it returns
      // a delivery result, including any release failure.
      dispatch = .refused
    }
    let consumption = dispatch == .completed
      ? PasteConsumption.wait(deadline: deadline, clock: clock, limit: .seconds(1),
        live: stillOwned, read: { try confirmed(read()) })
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
      !Task.isCancelled && clock.now() < until && live() && clock.now() < until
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
