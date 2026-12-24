import AppKit

extension NewDocument {
  // The window root is usually first. It cannot stand in for an absent
  // or ambiguous focus, even when the rest of the observation is complete.
  static func menuAnchor<Nodes: Collection>(_ nodes: Nodes, focus: Nodes.Element?, complete: Bool,
    independent: (Nodes.Index) -> Bool
  ) throws -> Nodes.Index where Nodes.Element: Equatable {
    guard let focus, let index = nodes.firstIndex(of: focus),
      !nodes[nodes.index(after: index)...].contains(focus), complete || independent(index)
    else { throw Refusal.stale }
    return index
  }
}

extension Desktop {
  @discardableResult
  func confirmLocal(_ call: MethodCall, observation: Observation, element: ElementState,
    deadline: ContinuousClock.Instant, message: String? = nil) throws -> Bool {
    guard !authorizedDesktop && !ownedSample else { return false }
    #if DEBUG || AGH_RELEASE
      let before = access.activity
      try access.checkInput(before)
      // The named setter has already passed live action and argument checks.
      // Preview exactly the text that the shared replacement executor receives.
      let replacement = call.kind == .performAction ? call.params["argument"] as? String : nil
      let content = message ?? replacement ?? (call.params["text"] as? String) ??
        call.params["value"].map { String(describing: $0) } ?? (call.params["action"] as? String)
      let effect = replacement == nil ? call.method : "setValue"
      switch LocalPairing.approve(effect, observation: observation, element: element,
        deadline: min(deadline, observation.expires), content: content) {
      case .cancelled: throw CancellationError()
      case .clicked:
        try access.confirmLocalClick(before: before, after: access.activity)
        return true
      case .approved:
        try access.checkInput(before)
        return false
      }
    #else
      throw Refusal.forbidden
    #endif
  }

  func createDocument(_ call: MethodCall, observation obs: Observation, lease: String,
    deadline: ContinuousClock.Instant, check: @escaping () throws -> Void) throws -> Object {
    let shortcut = call.kind == .pressKey
    guard !needsCreatedEditor, !obs.requiresCreatedEditor, !obs.window.window.readOnly, obs.visual == nil
    else { throw Refusal.forbidden }
    let anchor: ElementState
    if shortcut {
      guard !ownedSample, obs.submission == nil, obs.context.window == obs.window.window.ax,
        obs.pages != nil else { throw Refusal.forbidden }
      let index = try NewDocument.menuAnchor(obs.elements.lazy.map(\.control.node),
        focus: obs.context.focus, complete: obs.complete) { index in
          // Only the internally focused original editor can supply a local
          // baseline. The full menu is searched separately on both resolves.
          let editor = obs.elements[index]
          return editor.control.role == kAXTextAreaRole && editor.text?.focus == editor.control.node
            && editor.text?.selection != nil && obs.permitsElement(editor)
        }
      anchor = obs.elements[index]
    } else {
      guard let element = obs.elements.first(where: { $0.id == call.params["elementId"] as? String })
      else { throw Refusal.forbidden }
      anchor = element
    }
    // The local button route still needs its own explicit, delivered target.
    let rows: DocumentRows?
    if shortcut || obs.complete {
      rows = nil
    } else {
      guard !authorizedDesktop, !ownedSample, !model,
        obs.permitsElement(anchor), anchor.control.role == kAXButtonRole,
        obs.elements.filter({ NewDocument.matches(role: $0.control.role, label: $0.label) }).count == 1
      else { throw Refusal.forbidden }
      try obs.requireDelivered(anchor.id)
      rows = obs.pages?.document == nil ? DocumentRows.before(obs) : nil
      guard obs.pages?.document != nil || rows != nil else { throw Refusal.forbidden }
    }
    func resolve() throws -> NewDocument {
      try check()
      try demand(.now < min(deadline, obs.expires))
      try obs.window.check()
      try obs.context.check(obs.window.window)
      try obs.checkTreePath(anchor)
      if let pages = obs.pages, try obs.window.documentStamp() != pages.document { throw Refusal.stale }
      try anchor.validate(editing: shortcut && anchor.text != nil)
      if let rows, !rows.current(in: obs.window.window) { throw Refusal.stale }
      if !shortcut { return try NewDocument(anchor, shortcut: false) }
      let budget = AXReadBudget(recoveryCalls: obs.limit, deadline: min(deadline, obs.expires), check: check)
      let command = try NewDocument.menuCommand(anchor, in: obs, budget: budget)
      try obs.context.check(obs.window.window)
      try obs.checkTreePath(anchor)
      try anchor.validate(editing: anchor.text != nil)
      try budget.spend(0)
      return command
    }
    // Select once. A disabled, ambiguous or unreadable menu cannot authorize
    // another mechanism. sendDirected checks the absence again at dispatch.
    let command: NewDocument?
    if shortcut, directedKeys, call.params["windowId"] == nil, obs.window.window.keyboardTransport != nil,
      try AXUIElementCreateApplication(process.pid).linkedElement(kAXMenuBarAttribute,
        budget: AXReadBudget(recoveryCalls: obs.limit, deadline: min(deadline, obs.expires), check: check)) == nil {
      command = nil
    } else {
      command = try resolve()
    }
    try confirmLocal(call, observation: obs, element: anchor, deadline: deadline,
      message: "新建空白文稿或备忘录。应用可能自动保存并同步。")
    let activity = access.activity
    try access.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
      func verify() throws {
        try check()
        try access.checkDispatch(lease, epoch: call.epoch, action: call.operation, activity: activity)
      }
      let previous = windowStore
      func retire() {
        needsCreatedEditor = true
        createdEditor = nil
        access.windowActivity?.didDispatch(obs.target)
        invalidateWindows()
      }
      guard let command else {
        let input = InputDispatch(call: call, lease: lease, observation: obs, deadline: min(deadline, obs.expires),
          activity: activity, access: access, check: verify)
        let (result, editor) = try NewDocument.sendDirected(input, anchor: anchor)
        // Keep the window selection alive through the guardian's last
        // release. Even a partial chord retires the original observation.
        if result != .refused { retire() }
        try requireDelivery(result)
        guard let editor else { throw Refusal.unconfirmed }
        createdEditor = editor
        rememberDocumentWindows(previous)
        return
      }
      var dispatched = false
      do {
        let editor = try command.send(in: obs, activity: activity, deadline: deadline, beforeSend: {
          try command.check(resolve())
          try verify()
          retire()
          dispatched = true
        }, check: verify)
        guard let editor else { throw Refusal.unconfirmed }
        createdEditor = editor
        // Token continuity is allowed only after confirmed creation. No prior
        // window or observation is actionable until a fresh AX enumeration.
        rememberDocumentWindows(previous)
      } catch {
        if dispatched { throw Refusal.unconfirmed }
        throw error
      }
    }
    return ["dispatched": true]
  }
}
