import AppKit
import Carbon

// An authenticated write receipt, never an independent permission. The next
// key needs a new observation and a permit naming this exact operation.
struct FieldWrite {
  let operation: String
  private let window: String
  private let node: AXUIElement
  private let digest: String
  private let activity: Int
  private let expires = ContinuousClock.now + .seconds(30)

  static func accepts(_ text: String) -> Bool {
    text.utf8.count <= 253 && text.wholeMatch(of: #/https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}\/?#?/#) != nil
  }

  init?(_ call: MethodCall, _ obs: Observation, _ element: ElementState, activity: Int) {
    guard call.kind == .setValue, let value = call.params["value"] as? String,
      Self.accepts(value), call.params["windowId"] as? String == obs.target,
      element.control.role == kAXTextFieldRole, element.value == "",
      obs.context.focus == element.control.node, obs.context.window == obs.window.window.ax,
      obs.permitsElement(element) else { return nil }
    operation = call.operation
    window = obs.target
    node = element.control.node
    digest = sha(Data(value.utf8))
    self.activity = activity
  }

  func confirm(_ input: InputDispatch, _ element: ElementState) throws {
    let obs = input.observation
    let receiver = obs.window.window
    let process = receiver.owner
    guard input.call.confirmsField, input.activity == activity, .now < expires,
      obs.target == window, obs.context.window == receiver.ax, obs.context.focus == node,
      obs.permitsElement(element), element.control.role == kAXTextFieldRole,
      element.control.node == node, let value = element.value, sha(Data(value.utf8)) == digest,
      !KeyboardPlan.sensitive(obs.window.title), !KeyboardPlan.sensitive(element.label),
      let marker = input.access.pressMarker, let source = obs.inputSource,
      let number = obs.window.screenID, number == obs.window.catalogID
    else { throw Refusal.stale }
    try obs.requireDelivered(element.id)
    let owner = KeyGuardian.Owner(lease: input.lease, action: input.call.operation, epoch: input.call.epoch)
    let app = try process.validate()
    let stroke = KeyStroke(code: CGKeyCode(kVK_Return), flags: [])
    try input.send {
      try obs.checkTreePath(element)
      try element.validate()
      try source.requireSame(KeyboardSource.current())
      guard try node.safeKeyboardLabels(), receiver.numberIsCurrent, let field = element.frame,
        WindowSpace.read(number).displayed(onScreen: true, stageManager: WindowSpace.stageManager),
        try WindowLayer.visibility(WindowLayer.current(), pid: process.pid, bounds: obs.window.rect,
          id: number, field: field) == .visible
      else { throw Refusal.forbidden }
      try input.beforeSend()
      // The pair and its release stay on the original PID. Navigation may
      // immediately replace the editor. Only the caller observes that outcome.
      return try requireDelivery(stroke.send(to: process, in: input.access, owner: owner,
        marker: marker, alive: {
          .now < min(input.deadline, expires) && input.access.holding(owner, activity: activity)
        }, ready: {
          desktopAvailable() && Permissions.accessibilityGranted && app.isActive
            && NSWorkspace.shared.frontmostApplication == app && receiver.numberIsCurrent
            && (try? obs.context.check(receiver)) != nil
            && node.read(kAXFocusedAttribute) as? Bool == true
            && node.same(kAXWindowAttribute, receiver.ax)
            && (node.read(kAXValueAttribute) as? String)?.utf8.elementsEqual(value.utf8) == true
        }))
    }
  }
}
