import AppKit
import MacPrivateAPI

func methodKey(_ key: String) -> String {
  switch key {
  case "command": return "meta"
  case "control": return "ctrl"
  case "option": return "alt"
  default: return key
  }
}

extension MethodCall {
  // An application scope permits the app's internal focus to choose the
  // receiver, never an arbitrary observed window or a matching button.
  func keyboardTarget<Window: Equatable>(
    focused: Window?, windows: [String: Window], windowId requestedWindowId: String? = nil
  ) throws -> String {
    guard kind == .pressKey || kind == .sendKeyEvent, !releasesInput,
      let focused else { throw Refusal.stale }
    let matches = windows.filter { $0.value == focused }
    guard matches.count <= 1 else { throw Refusal.ambiguous }
    let requested = requestedWindowId ?? params["windowId"] as? String
    guard let target = matches.first?.key,
      requested == nil || requested == target else { throw Refusal.stale }
    return target
  }

  func actionSchema() throws -> Object {
    guard kind == .getActionSchema else { throw Refusal.invalidRequest }
    return try AXCatalog.schema(for: params.string("action"))
  }
}

extension Desktop {
  private func actions(_ obs: Observation, _ id: String?, check: () throws -> Void) throws -> [String] {
    guard let id, let el = obs.element(for: id) else { throw Refusal.stale }
    try obs.checkTreePath(el)
    try el.validate()
    let names = try AXCatalog.live(el).names
    try check()
    try obs.context.check(obs.window.window)
    try obs.checkTreePath(el)
    try el.validate()
    return names
  }

  func operateInput(
    _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
    admission: WindowAdmission?, check: @escaping () throws -> Void
  ) throws -> Any {
    let p = call.params
    let method = call.kind
    let rawWindow = p["windowId"] as? String
    let window = rawWindow.map { windowStore.internalID(for: $0) ?? $0 }
    if authorizedDesktop && !ownedSample {
      if method == .invoke, let snapshot = p["snapshotId"] as? String, elementSnapshot(snapshot) != nil {
        return try invokeElement(call, lease: lease, deadline: deadline, check: check)
      }
      if method == .setValue, let snapshot = p["snapshotId"] as? String, elementSnapshot(snapshot) != nil {
        return try setElementValue(call, lease: lease, deadline: deadline, check: check)
      }
      if method == .pressKey {
        return try pressApplicationKey(call, lease: lease, deadline: deadline, check: check)
      }
      if method == .typeText {
        return try typeApplicationText(call, lease: lease, deadline: deadline, check: check)
      }
      if [.click, .mouseMove, .drag, .scroll].contains(method), p["elementId"] == nil,
        !call.semanticHover, let window,
        evidence.pixelObservation(window) != nil
      {
        return try operatePixelInput(
          call, lease: lease, deadline: deadline, target: window, check: check)
      }
    }
    let prior = fieldWrite
    fieldWrite = nil
    let snapshot = p["snapshotId"] as? String
    let held: HeldInputs.Input?
    switch method {
    case .sendKeyEvent: held = .key(methodKey(try p.string("key")))
    case .toggleMouse: held = .button(try p.string("mouseButton"))
    default: held = nil
    }
    if let held {
      try demand(authorizedDesktop && !ownedSample)
      // Key-up and button-up belong to the existing press. Never require a new snapshot.
      if call.releasesInput {
        try requireDelivery(access.releaseHeld(lease: lease, epoch: call.epoch, target: window, input: held))
        hover = nil
        return ["dispatched": true]
      }
    }
    let keyboard = method == .pressKey || method == .sendKeyEvent
    let target: String
    if keyboard {
      guard authorizedDesktop || window != nil else { throw Refusal.forbidden }
      let app = AXUIElementCreateApplication(process.pid)
      let focus = try app.checkedElement(kAXFocusedWindowAttribute)
      guard process.isCurrent, focus?.belongs(to: process.pid) == true else { throw Refusal.stale }
      target = try call.keyboardTarget(
        focused: focus, windows: windows.mapValues { $0.window.ax }, windowId: window)
    } else {
      target = try evidence.target(window: window, snapshot: snapshot)
    }
    try access.windowActivity?.select(target)
    guard let obs = observations[target], snapshot == nil || snapshot == obs.id,
      !keyboard || obs.context.window == obs.window.window.ax,
      obs.revision["controlEpoch"] == call.epoch, obs.revision["grantRevision"] == call.grant,
      obs.expires > .now, windows[target]?.window.ax == obs.window.window.ax,
      !minimizedTargets.contains(target), !PixelControl.sensitive(obs.window.title)
    else { throw Refusal.stale }
    try obs.window.check()
    if let pages = obs.pages, try obs.window.documentStamp() != pages.document {
      evidence.discard(target)
      throw Refusal.stale
    }
    try obs.context.check(obs.window.window)
    try access.requireControl()
    let id = p["elementId"] as? String
    if let id { try obs.requireDelivered(id) }
    if method == .listActions { return try actions(obs, id, check: check) }
    guard !obs.window.window.readOnly else { throw Refusal.forbidden }
    let element = obs.elements.first { el in
      if let id { return el.id == obs.resolveElementId(id) }
      return obs.context.focus == el.control.node
    }
    let end = min(deadline, obs.expires)
    func input() -> InputDispatch {
      InputDispatch(call: call, lease: lease, observation: obs, deadline: end, activity: access.activity,
        access: access, check: check)
    }
    if let held {
      try demand(p["direction"] as? String == "down" && access.pressMarker != nil)
      let device = input()
      let route = try HeldRoute(input: held, hover: hover, plan: device.plan("CGEventToPid"))
      hover = nil
      try device.send {
        let watch = try route.arm(action: call.operation)
        return try requireDelivery(access.hold(
          .init(lease: lease, action: call.operation, epoch: call.epoch), activity: device.activity,
          target: target, application: window == nil, input: held, route: watch))
      }
      return ["dispatched": true]
    }
    try demand(try access.held.inputs(target: target).isEmpty)
    hover = nil
    if call.confirmsField {
      defer { retireObservation(target) }
      guard directedKeys, let prior, let element else { throw Refusal.forbidden }
      try prior.confirm(input(), element)
      return ["dispatched": true]
    }
    let shortcut = try method == .pressKey ? Shortcut(params: p) : nil
    let semanticClick =
      method == .click && id != nil && (p["mouseButton"] as? String ?? "left") == "left"
      && (p["clickCount"] as? Int ?? 1) == 1 && p["holdMs"] == nil
      && (p["modifiers"] as? [String] ?? []).isEmpty
      && element?.catalog.command?.mechanism == kAXPressAction
    let createsDocument: Bool
    if method == .invoke || semanticClick, let element, let label = element.rawLabel {
      createsDocument = NewDocument.matches(role: element.control.role, label: label)
    } else { createsDocument = shortcut == .newDocument }
    if createsDocument {
      return try createDocument(call, observation: obs, lease: lease, deadline: deadline, check: check)
    }
    defer { if method != .mouseMove { retireObservation(target) } }
    if method == .scroll, !obs.restrictedWrite, let request = try? ScrollRequest(p) {
      let area = try obs.scrollArea(request)
      try confirmLocal(call, observation: obs, element: area, deadline: deadline)
      try input().scroll(request, area: area)
      return ["dispatched": true]
    }
    if !semanticClick && [.mouseMove, .click, .drag, .scroll].contains(method) {
      return try point(input(), semanticHover: call.semanticHover ? evidence.semanticHover : nil)
    }
    guard let el = element, el.enabled, el.id != obs.submission?.element.id,
      !PixelControl.sensitive(el.label) else { throw Refusal.forbidden }
    _ = id
    var activation: AXCommand?
    if method == .performAction || method == .invoke {
      try demand(obs.permitsElement(el))
      try obs.checkTreePath(el)
      try el.validate()
      let catalog = try AXCatalog.live(el)
      activation = try call.activation(in: catalog, lease: lease)
      if method == .invoke && activation == nil {
        return ["dispatched": false]
      }
    }
    let approved = try confirmLocal(call, observation: obs, element: el, deadline: deadline)
    try apply(input(), element: el, shortcut: shortcut, activation: activation,
      approvalClick: approved, admission: admission)
    if directedKeys && method == .setValue {
      fieldWrite = FieldWrite(call, obs, el, activity: access.activity)
    }
    if obs.editor != nil && obs.requiresCreatedEditor { finishDocumentWrite() }
    return ["dispatched": true]
  }
}

extension Desktop {
  private func lightFocusedWindow(_ call: MethodCall, lease: String) {
    guard let slot = VisualCoordinator.shared.slot(access, lease: lease, epoch: call.epoch,
      actionID: call.operation),
      let focused = AXUIElementCreateApplication(process.pid).element(kAXFocusedWindowAttribute),
      let id = WindowServerAPI().windowID(focused, accepted: nativeAcceptance), id != 0
    else { return }
    VisualCoordinator.shared.light(slot, window: id, pid: process.pid, activity: access.activity)
  }

  // Application-scoped text dispatch follows the current focused text control.

  // The exact bytes are carried on process-directed Unicode key events.
  func typeApplicationText(
    _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
    check: @escaping () throws -> Void
  ) throws -> Object {
    let p = call.params
    guard p["useSystemInput"] as? Bool != true else { throw Refusal.forbidden }
    guard let text = p["text"] as? String else { throw Refusal.invalidRequest }
    try TextWrite.validate(text)
    try access.requireControl()
    try check()
    _ = try process.validate()
    let app = AXUIElementCreateApplication(process.pid)
    // AX-less apps still maintain an internal keyboard focus for process-
    // directed events. When AX exposes a focused control, never type into a
    // secure or sensitive one; otherwise follow the application's own focus.
    let focus = app.element(kAXFocusedUIElementAttribute)
    if let focus, !focus.belongs(to: process.pid) { throw Refusal.stale }
    if let focus {
      let role = try focus.checkedRead(kAXRoleAttribute) as? String ?? ""
      let subrole = try focus.subrole()
      guard role != "AXSecureTextField",
        subrole == nil || subrole != kAXSecureTextFieldSubrole else { throw Refusal.forbidden }
      for attr in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute,
        kAXHelpAttribute] {
        if let value = focus.read(attr) as? String, KeyboardPlan.sensitive(value) {
          throw Refusal.forbidden
        }
      }
      if let identifier = focus.read(kAXIdentifierAttribute) as? String,
        KeyboardPlan.sensitive(identifier)
      {
        throw Refusal.forbidden
      }
    }
    if let requested = p["windowId"] as? String {
      guard let token = windowStore.internalID(for: requested),
        let identity = windowStore.identities[token] else { throw Refusal.stale }
      guard let focusedWindow = try app.checkedElement(kAXFocusedWindowAttribute),
        CFEqual(focusedWindow, identity.window.ax), !KeyboardPlan.sensitive(identity.title)
      else { throw Refusal.stale }
    } else if let focusedWindow = app.element(kAXFocusedWindowAttribute),
      let title = try? focusedWindow.checkedRead(kAXTitleAttribute) as? String,
      KeyboardPlan.sensitive(title)
    {
      throw Refusal.forbidden
    }
    if p["snapshotId"] != nil || p["elementId"] != nil {
      guard p["snapshotId"] != nil, p["elementId"] != nil, let focus else {
        throw p["snapshotId"] != nil && p["elementId"] != nil
          ? Refusal.stale : Refusal.invalidRequest
      }
      let element = try stateElement(call, check: check)
      guard CFEqual(element, focus) else { throw Refusal.stale }
    }
    let fence = access
    let target = process
    let activity = fence.activity
    guard let marker = fence.pressMarker else { throw Refusal.forbidden }
    let owner = KeyGuardian.Owner(lease: lease, action: call.operation, epoch: call.epoch)
    guard let source = CGEventSource(stateID: .combinedSessionState) else {
      throw Refusal.unavailable
    }
    let parts = try UnicodeInsertion.chunks(text)
    let stroke = KeyStroke(code: CGKeyCode(49), flags: [])
    lightFocusedWindow(call, lease: lease)
    try fence.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
      try check()
      let alive = { .now < deadline && fence.holding(owner, activity: activity) && target.isCurrent }
      for part in parts {
        try check()
        guard alive() else { throw Refusal.unconfirmed }
        let pair = try stroke.events(source: source)
        try UnicodeInsertion.encode(Array(part.utf16), on: pair.down)
        let ready = {
          desktopAvailable() && Permissions.accessibilityGranted && target.isCurrent
            && CGPreflightPostEventAccess()
            && (try? KeyboardPlan.released(stroke.code)) != nil
        }
        let result = KeyStroke.send(pair, in: fence, owner: owner, marker: marker,
          alive: alive, ready: ready,
          down: { event in
            event.timestamp = DispatchTime.now().uptimeNanoseconds
            event.postToPid(target.pid)
            Thread.sleep(forTimeInterval: 0.008)
          },
          release: { event in
            guard CGPreflightPostEventAccess(),
              !CGEventSource.keyState(.hidSystemState, key: stroke.code), target.isCurrent else {
              return false
            }
            event.timestamp = DispatchTime.now().uptimeNanoseconds
            event.postToPid(target.pid)
            guard target.isCurrent else { return false }
            return (try? KeyboardPlan.released(stroke.code)) != nil
          })
        _ = try requireDelivery(result)
        Thread.sleep(forTimeInterval: 0.008)
      }
    }
    return ["dispatched": true]
  }

  // Application-scoped key dispatch follows the focused application target.
  // The key pair and its release stay bound to this process and lease.
  func pressApplicationKey(
    _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
    check: @escaping () throws -> Void
  ) throws -> Object {
    let p = call.params
    guard p["windowId"] == nil else { throw Refusal.invalidRequest }
    let system = p["useSystemInput"] as? Bool == true
    try access.requireControl()
    guard let key = p["key"] as? String else { throw Refusal.invalidRequest }
    let modifiers = p["modifiers"] as? [String] ?? []
    let stroke = try KeyChord.directStroke(key: key, modifiers: modifiers)
    try check()
    _ = try process.validate()
    let fence = access
    let target = process
    let activity = fence.activity
    guard let marker = fence.pressMarker else { throw Refusal.forbidden }
    let owner = KeyGuardian.Owner(lease: lease, action: call.operation, epoch: call.epoch)
    guard let source = CGEventSource(stateID: .combinedSessionState) else {
      throw Refusal.unavailable
    }
    let pair = try stroke.events(source: source)
    if system {
      try InputAdmission.system.wait(until: min(deadline, .now + .seconds(1)),
        ready: { InputAdmission.system.ready }, check: check,
        pause: { Thread.sleep(forTimeInterval: 0.02) })
    }
    lightFocusedWindow(call, lease: lease)
    try fence.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
      try check()
      let alive = { .now < deadline && fence.holding(owner, activity: activity) }
      let ready = {
        desktopAvailable() && Permissions.accessibilityGranted && target.isCurrent
          && CGPreflightPostEventAccess()
          && (!system || (InputAdmission.system.ready &&
            NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid))
          && (try? KeyboardPlan.released(stroke.code)) != nil
      }
      let result = KeyStroke.send(pair, in: fence, owner: owner, marker: marker,
        alive: alive, ready: ready,
        down: { event in
          event.timestamp = DispatchTime.now().uptimeNanoseconds
          if system { event.post(tap: .cghidEventTap) } else { event.postToPid(target.pid) }
          Thread.sleep(forTimeInterval: 0.008)
        },
        release: { event in
          guard CGPreflightPostEventAccess(),
            !CGEventSource.keyState(.hidSystemState, key: stroke.code), system || target.isCurrent else {
            return false
          }
          event.timestamp = DispatchTime.now().uptimeNanoseconds
          if system { event.post(tap: .cghidEventTap) } else { event.postToPid(target.pid) }
          guard target.isCurrent else { return false }
          return (try? KeyboardPlan.released(stroke.code)) != nil
        })
      _ = try requireDelivery(result)
    }
    return ["dispatched": true]
  }
}

@discardableResult
func requireDelivery(_ result: KeyGuardian.Result) throws -> Bool {
  switch result {
  case .completed: return true
  case .refused: throw Refusal.forbidden
  case .interrupted: throw Refusal.unconfirmed
  case .isolated: throw Refusal.cleanupFailed
  }
}
