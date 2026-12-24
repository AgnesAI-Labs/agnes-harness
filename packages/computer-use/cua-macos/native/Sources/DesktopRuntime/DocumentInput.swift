import AppKit

extension Desktop {
  @discardableResult
  func confirmLocal(_ call: MethodCall, observation: Observation, element: ElementState,
    deadline: ContinuousClock.Instant, message: String? = nil) throws -> Bool {
    guard !authorizedDesktop && !ownedSample else { return false }
    #if DEBUG || AGH_RELEASE
      let before = access.activity
      try access.checkInput(before)
      let content = message ?? (call.params["text"] as? String) ??
        call.params["value"].map { String(describing: $0) } ?? (call.params["action"] as? String)
      switch LocalPairing.approve(call.method, observation: observation, element: element,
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
    guard !needsCreatedEditor, !ownedSample || !shortcut,
      let anchor = obs.elements.first(where: {
        if shortcut { return $0.control.node == obs.context.focus || $0.control.node == obs.window.window.ax }
        return $0.id == call.params["elementId"] as? String
      }) else { throw Refusal.forbidden }
    // A local creation needs independent evidence of the original document.
    // A partial list is not proof of command uniqueness or of a new editor.
    let rows: DocumentRows?
    if obs.complete && !obs.restrictedWrite {
      rows = nil
    } else {
      guard !authorizedDesktop, !ownedSample, !model, !shortcut, !obs.complete,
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
      if !shortcut { try anchor.validate() }
      if let rows, !rows.current(in: obs.window.window) { throw Refusal.stale }
      if !shortcut { return try NewDocument(anchor, shortcut: false) }
      let budget = AXReadBudget(recoveryCalls: obs.limit, deadline: min(deadline, obs.expires), check: check)
      return try NewDocument.menuCommand(anchor, in: obs, budget: budget)
    }
    let command = try resolve()
    try confirmLocal(call, observation: obs, element: anchor, deadline: deadline,
      message: "新建空白文稿或备忘录。应用可能自动保存并同步。")
    let activity = access.activity
    try access.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
      func verify() throws {
        try check()
        try access.checkDispatch(lease, epoch: call.epoch, action: call.operation, activity: activity)
      }
      let previous = windowStore
      var dispatched = false
      do {
        let editor = try command.send(in: obs, activity: activity, beforeSend: {
          try command.check(resolve())
          try verify()
          needsCreatedEditor = true
          createdEditor = nil
          access.windowActivity?.didDispatch(obs.target)
          invalidateWindows()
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
