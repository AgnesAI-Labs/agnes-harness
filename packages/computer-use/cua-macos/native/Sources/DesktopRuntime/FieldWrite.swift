import AppKit
import Carbon
import OSLog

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

  // History is an independent read, including the automatic before/after
  // thumbnails. It cannot extend this deadline or grant access to a peer.
  func retained(by call: MethodCall) -> Bool {
    .now < expires && call.params["windowId"] as? String == window &&
      (call.confirmsField || call.kind == .getState || call.history)
  }

  func confirm(_ input: InputDispatch, _ element: ElementState) throws {
    enum Phase: String { case receipt, observation, dispatch, path, labels, space, cover, fence, key, complete }
    var phase = Phase.receipt
    defer {
      if phase != .complete {
        Logger(subsystem: "ai.agnes.computer-use", category: "input")
          .error("fieldConfirmation failed stage=\(phase.rawValue, privacy: .public)")
      }
    }
    let obs = input.observation
    let receiver = obs.window.window
    let process = receiver.owner
    guard input.call.confirmsField, input.activity == activity, .now < expires,
      obs.target == window, obs.context.window == receiver.ax, obs.context.focus == node,
      obs.permitsElement(element), element.control.role == kAXTextFieldRole,
      element.control.node == node, let value = element.value, sha(Data(value.utf8)) == digest,
      !KeyboardPlan.sensitive(obs.window.title), !KeyboardPlan.sensitive(element.label),
      let marker = input.access.pressMarker,
      let number = obs.window.screenID, number == obs.window.catalogID
    else { throw Refusal.stale }
    phase = .observation
    try obs.requireDelivered(element.id)
    let owner = KeyGuardian.Owner(lease: input.lease, action: input.call.operation, epoch: input.call.epoch)
    let app = try process.validate()
    let stroke = KeyStroke(code: CGKeyCode(kVK_Return), flags: [])
    phase = .dispatch
    try input.send {
      phase = .path
      try obs.checkTreePath(element)
      try element.validate()
      phase = .labels
      guard try node.safeKeyboardLabels(), receiver.numberIsCurrent, let field = element.frame
      else { throw Refusal.forbidden }
      phase = .space
      guard WindowSpace.read(number).displayed(onScreen: true, stageManager: WindowSpace.stageManager)
      else { throw Refusal.forbidden }
      phase = .cover
      // The verified field's own application may draw an attached popup over
      // the frame. Focus and exact value still prove the original field owns
      // the key; another process covering the field remains a refusal.
      guard try WindowLayer.visibility(WindowLayer.current(), pid: process.pid, bounds: obs.window.rect,
          id: number, field: field, ignoringSameOwner: true) == .visible
      else { throw Refusal.forbidden }
      phase = .fence
      try input.beforeSend()
      phase = .key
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
    phase = .complete
  }
}
