import AppKit

extension PanelReceiver {
  // A document approval cannot be used for an attached receiver. Reuse
  // the bounded panel walk so that a panel still gets its own verification
  // and ordinary AX targets keep the full snapshot depth.
  func requireInputHost(_ host: AXWindowBinding<Node>, focusedWindow: Node, target: Node, focus: Node,
    windowOf: (Node) throws -> Node?, modal: (Node) throws -> Bool?) throws {
    let expected = (focusedWindow, focus)
    guard host.pid > 1, host.launched > 0, try started(host.pid) == host.launched,
      try pid(focusedWindow) == host.pid, try pid(focus) == host.pid,
      try serviceFocus(host.pid) == expected
    else { throw Refusal.stale }
    var source = self
    var transient = false
    source.role = { node in
      let kind = try role(node)
      if kind == kAXSheetRole || kind == "AXPopover" || kind == kAXMenuRole { transient = true }
      return kind
    }
    try source.requireHost(host, focusedWindow: focusedWindow, target: target, focus: focus)
    guard !transient else { throw Refusal.forbidden }

    // AXParent and AXWindow must agree. A host-owned AX proxy can point
    // to another process's window even when every parent is local.
    func check(_ control: Node, in window: Node, number expectedID: CGWindowID?) throws {
      if control != window, try windowOf(control) != window { throw Refusal.stale }
      if let id = try number(control), id != expectedID { throw Refusal.stale }
    }
    func document(_ window: Node) throws -> CGWindowID? {
      guard try role(window) == kAXWindowRole, try modal(window) == false else { throw Refusal.stale }
      guard let id = try number(window) else { return nil }
      guard id != 0, try serverOwner(id) == host.pid else { throw Refusal.stale }
      return id
    }
    guard try document(host.element) == host.number else { throw Refusal.stale }
    var focusID = host.number
    if focusedWindow != host.element {
      focusID = try document(focusedWindow)
      if let focusID, focusID == host.number { throw Refusal.stale }
    }
    try check(target, in: host.element, number: host.number)
    if focus != target { try check(focus, in: focusedWindow, number: focusID) }
    guard try serviceFocus(host.pid) == expected, try started(host.pid) == host.launched
    else { throw Refusal.stale }
  }
}

// Exists only during a single admitted call. No executable closure or
// reviewed request is persisted while waiting for Host approval.
struct InputContext {
  let lease: String
  let epoch: Int
  let mechanism: String
  let observation: Observation
  let deadline: ContinuousClock.Instant
  let activity: Int
  let fence: SessionFence
  let keyboard: KeyboardPlan?
}

// Prepared only for this request. The same checks run again at each OS send.
struct InputDispatch {
  let call: MethodCall
  let lease: String
  let observation: Observation
  let deadline: ContinuousClock.Instant
  let activity: Int
  let access: SessionFence
  let check: () throws -> Void

  func plan(_ mechanism: String, keyboard: KeyboardPlan? = nil) -> InputContext {
    InputContext(lease: lease, epoch: call.epoch, mechanism: mechanism, observation: observation,
      deadline: deadline, activity: activity, fence: access, keyboard: keyboard)
  }

  func beforeSend() throws {
    try check()
    try demand(.now < deadline)
    try observation.window.check()
    if let pages = observation.pages, try observation.window.documentStamp() != pages.document {
      throw Refusal.stale
    }
    let window = observation.window.window
    guard let focusedWindow = observation.context.window, let focus = observation.context.focus,
      window.owner.isCurrent else { throw Refusal.stale }
    let target: AXUIElement
    if let id = call.params["elementId"] as? String {
      guard let element = observation.elements.first(where: { $0.id == id }),
        element.control.window.binding == window.binding else { throw Refusal.stale }
      target = element.control.node
    } else {
      target = window.ax
    }
    let budget = AXReadBudget(deadline: min(deadline, observation.expires), check: check)
    try window.panelReceiver(budget).requireInputHost(window.binding,
      focusedWindow: focusedWindow, target: target, focus: focus,
      windowOf: { try $0.linkedElement(kAXWindowAttribute, budget: budget) },
      modal: { node in
        guard let flag = try node.checkedRead(kAXModalAttribute, budget: budget),
          CFGetTypeID(flag) == CFBooleanGetTypeID() else { return nil }
        return flag as? Bool
      })
    guard window.owner.isCurrent else { throw Refusal.stale }
    try budget.spend(0)
    try access.checkDispatch(lease, epoch: call.epoch, action: call.operation, activity: activity)
  }

  func send(_ body: () throws -> Bool) throws {
    try access.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
      try beforeSend()
      defer { access.windowActivity?.didDispatch(observation.target) }
      guard try body() else { throw Refusal.unconfirmed }
    }
  }
}
