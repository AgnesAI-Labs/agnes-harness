import AppKit
import MacPrivateAPI

// An application shortcut still has an internal receiver. Only a positively
// identified menu-less document window is eligible here. A failed, disabled
// or ambiguous AX menu command must never be retried as a key event.
enum KeyboardInput {
  typealias CreationCheck = (PrivateAcceptance.Stroke, KeyEventRoute.Form) throws -> Bool

  static func creation<Node: Hashable>(
    window: String, binding: AXWindowBinding<Node>, screenID: CGWindowID?,
    roots: AXRootSources<Node>, menu: Node?, source: KeyboardSource,
    availability: PrivateAvailability, accepted: PrivateAcceptance, postAllowed: Bool,
    approved: @escaping CreationCheck
  ) throws -> KeyEventRoute {
    guard menu == nil, roots.focused == binding.element,
      roots.appChildren == [binding.element], roots.windows == [binding.element]
    else { throw Refusal.stale }
    let chord = try KeyChord("n", ["meta"])
    return try KeyEventRoute(window: window, binding: binding, screenID: screenID,
      chord: chord, source: source, stroke: chord.resolve(source.layout),
      availability: availability, accepted: accepted, postAllowed: postAllowed,
      approvedCreation: approved)
  }

  // Called inside the original dispatch, before any menu action. The caller
  // must independently authorize creation for this application and verify
  // the blank editor and preservation of the original document on readback.
  static func sendCreation(_ input: InputDispatch, anchor: ElementState,
    approved: @escaping CreationCheck,
    verifyEffect: (DocumentWindows<AXUIElement>) throws -> Bool
  ) throws -> KeyGuardian.Result {
    let obs = input.observation
    let window = obs.window.window
    let process = window.owner
    guard input.call.kind == .pressKey, !input.call.sample, input.call.params["windowId"] == nil,
      try Shortcut(params: input.call.params) == .newDocument,
      !obs.restrictedWrite, obs.submission == nil, obs.pages != nil, obs.permitsElement(anchor),
      obs.context.window == window.ax, obs.context.focus == anchor.control.node,
      anchor.control.role == kAXTextAreaRole, anchor.text?.selection != nil,
      anchor.text?.focus == anchor.control.node, anchor.text?.window == window.ax,
      anchor.text?.purpose == "typeText", anchor.catalog.command == nil, let value = anchor.value,
      !KeyboardPlan.sensitive(obs.window.title), !KeyboardPlan.sensitive(anchor.label),
      let source = obs.inputSource, let transport = window.keyboardTransport,
      obs.window.catalogID == obs.window.screenID,
      let foreground = NSWorkspace.shared.frontmostApplication
    else { throw Refusal.forbidden }
    let budget = AXReadBudget(recoveryCalls: obs.limit, deadline: min(input.deadline, obs.expires),
      check: input.check)
    let app = AXUIElementCreateApplication(process.pid)
    let original = try DocumentWindows.read(window, budget: budget)
    guard original.focused == window.ax else { throw Refusal.stale }
    func current() throws {
      try budget.spend(0)
      try source.requireSame(KeyboardSource.current())
      guard desktopAvailable(), Permissions.probe().ready, process.isCurrent, window.numberIsCurrent,
        NSWorkspace.shared.frontmostApplication == foreground else { throw Refusal.stale }
    }
    func resolve() throws -> KeyEventRoute {
      try input.beforeSend()
      try obs.checkTreePath(anchor, budget: budget)
      try anchor.validate(editing: true)
      guard anchor.control.node.read(kAXFocusedAttribute) as? Bool == true,
        try anchor.control.node.safeKeyboardLabels(),
        try DocumentWindows.read(window, budget: budget) == original else { throw Refusal.stale }
      let route = try creation(window: obs.target, binding: window.binding, screenID: obs.window.screenID,
        roots: app.rootSources(budget: budget), menu: app.linkedElement(kAXMenuBarAttribute, budget: budget),
        source: source, availability: transport.server.availability, accepted: transport.accepted,
        postAllowed: CGPreflightPostEventAccess(), approved: approved)
      try KeyboardPlan.released(nil)
      try obs.context.check(window)
      try current()
      return route
    }
    let route = try resolve()
    let owner = KeyGuardian.Owner(lease: input.lease, action: input.call.operation, epoch: input.call.epoch)
    return try route.performPrepared(using: transport.server, accepted: transport.accepted,
      in: input.access, owner: owner, activity: input.activity, deadline: input.deadline,
      check: { releasing in
        if !releasing { return try resolve() }
        // New-document creation can move internal focus after the main down.
        // Never resolve a new recipient for the up or a second command.
        try current()
        return route
      }, canRelease: { target, _ in target == route.target && process.isCurrent },
      verifyEffect: {
        try current()
        guard try verifyEffect(original),
          original.confirms(try DocumentWindows.read(window, budget: budget), insertedRow: false),
          anchor.control.node.belongs(to: process.pid),
          anchor.control.node.same(kAXWindowAttribute, window.ax),
          let after = anchor.control.textAreaValue, TextWrite.matches(value, after)
        else { return false }
        try current()
        return true
      })
  }
}
