import AppKit

struct ReceiverState: Codable, Equatable {
  struct Message: Codable, Equatable {
    let nonce, account, recipient, recipientKind, content: String
    let contentRevision, attachments: Int

    // Swift String equality folds canonically equivalent spellings. The
    // approved bytes, including identifiers, must survive readback unchanged.
    static func == (lhs: Self, rhs: Self) -> Bool {
      lhs.nonce.utf8.elementsEqual(rhs.nonce.utf8)
        && lhs.account.utf8.elementsEqual(rhs.account.utf8)
        && lhs.recipient.utf8.elementsEqual(rhs.recipient.utf8)
        && lhs.recipientKind.utf8.elementsEqual(rhs.recipientKind.utf8)
        && lhs.content.utf8.elementsEqual(rhs.content.utf8)
        && lhs.contentRevision == rhs.contentRevision && lhs.attachments == rhs.attachments
    }
  }
  let message: Message
  let sequence: Int
  let status: String

  static func read(_ marker: String?) -> ReceiverState? {
    guard let marker, marker.utf8.count <= 2048, let data = Data(base64Encoded: marker),
      let row = try? Wire.object(data),
      (try? row.fields(["message", "sequence", "status"])) != nil,
      let message = try? row.object("message"),
      (try? message.fields([
        "nonce", "account", "recipient", "recipientKind", "content", "contentRevision", "attachments",
      ])) != nil,
      let state = try? JSONDecoder().decode(Self.self, from: data),
      ["person", "group"].contains(state.message.recipientKind),
      !state.message.account.isEmpty, !state.message.recipient.isEmpty, !state.message.content.isEmpty,
      UUID(uuidString: state.message.nonce) != nil, state.message.attachments == 0,
      state.message.contentRevision > 0, state.sequence >= 0
    else { return nil }
    return state
  }

  var matchesFixture: Bool {
    #if DEBUG
      return status == "draft" && sequence == 0 && message == SampleReceiver.envelope(nonce: message.nonce)
    #else
      return false
    #endif
  }

  func proof(after before: ReceiverState) throws -> String {
    guard before.status == "draft", message == before.message, sequence > before.sequence,
      sequence - before.sequence == 1, ["accepted", "local_echo"].contains(status)
    else { throw Refusal.unconfirmed }
    return status
  }
}

#if DEBUG
  // Isolated in the helper's own child. One immutable synthetic envelope,
  // one destination and no network, filesystem or user account access.
  public final class SampleReceiver: NSObject {
    static func envelope(nonce: String) -> ReceiverState.Message {
      .init(nonce: nonce, account: "sender", recipient: "recipient-42",
        recipientKind: "person", content: "Hello", contentRevision: 1, attachments: 0)
    }
    private let message = SampleReceiver.envelope(nonce: UUID().uuidString)
    private(set) var inbox = [ReceiverState.Message]()
    public private(set) var deliveries = 0
    private let echoOnly: Bool

    public init(echoOnly: Bool = false) { self.echoOnly = echoOnly }

    private func publish(_ status: String, on button: NSButton) {
      let state = ReceiverState(message: message, sequence: deliveries, status: status)
      button.setAccessibilityIdentifier((try? JSONEncoder().encode(state))?.base64EncodedString())
    }

    public func button() -> NSButton {
      let button = NSButton(title: "Submit Hello", target: self, action: #selector(receive(_:)))
      publish("draft", on: button)
      return button
    }

    @objc private func receive(_ button: NSButton) {
      guard deliveries == 0 else { return }
      deliveries += 1
      if !echoOnly { inbox.append(message) }
      publish(echoOnly ? "local_echo" : "accepted", on: button)
      button.isEnabled = false
    }
  }
#endif

// The marker is meaningful only for the process launched and held by the
// debug sample session. A matching label or AX identifier elsewhere is inert.
struct Submission {
  let element: ElementState
  let state: ReceiverState
  let context: AXContext
  let revision: Int

  static func capture(_ nodes: SnapshotRows<ElementState>, owned: Bool, context: AXContext, revision: Int) -> Submission? {
    #if DEBUG
      guard owned else { return nil }
      let candidates = nodes.filter {
        $0.control.role == kAXButtonRole &&
          ReceiverState.read($0.control.node.read(kAXIdentifierAttribute) as? String)?.status == "draft"
      }
      guard candidates.count == 1, let el = candidates.first, el.pressed,
        let marker = el.control.node.read(kAXIdentifierAttribute) as? String,
        let state = ReceiverState.read(marker), state.status == "draft"
      else { return nil }
      let value = Submission(element: el, state: state, context: context, revision: revision)
      return (try? value.check()) == nil ? nil : value
    #else
      return nil
    #endif
  }

  func marker() throws -> ReceiverState {
    let control = element.control
    let pid = control.window.owner.pid
    try context.check(control.window)
    guard control.node.belongs(to: pid), control.node.same(kAXWindowAttribute, control.window.ax),
      control.node.read(kAXRoleAttribute) as? String == kAXButtonRole,
      let marker = ReceiverState.read(control.node.read(kAXIdentifierAttribute) as? String)
    else { throw Refusal.stale }
    return marker
  }

  func check() throws {
    guard try marker() == state else { throw Refusal.stale }
  }
}

struct SubmissionActivity {
  let count: Int

  init(_ fence: SessionFence, prepared: Int, step: Bool) throws {
    // A step permit can account for exactly one authenticated Desktop click.
    // checkInput invokes the active review guard and also samples for later input.
    if step && fence.reviewStart != prepared {
      fence.takeover()
      throw UserBusy()
    }
    count = step ? prepared + 1 : prepared
    try fence.checkInput(count)
  }

  func checkRead(_ fence: SessionFence, lease: String, epoch: Int) throws {
    try fence.check(lease, epoch)
    try fence.checkInput(count)
  }
}

#if DEBUG
  extension Desktop {
    // The fixture has one immutable envelope. Never route a failed match
    // through ordinary AX commands, pointer delivery or a second attempt.
    func submitFixture(_ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
      tracker: ActivityTracker, check: @escaping () throws -> Void) throws -> Object {
      let p = call.params
      let target = try p.string("windowId")
      guard ownedSample, call.sample, let obs = observations[target],
        obs.id == p["snapshotId"] as? String, obs.complete, !obs.restrictedWrite,
        obs.revision["controlEpoch"] == call.epoch, obs.revision["grantRevision"] == call.grant,
        let stamp = obs.sampleStamp, let draft = obs.submission,
        draft.element.id == (p["elementId"] as? String).map(obs.resolveElementId), draft.state.matchesFixture,
        windows[target]?.window.ax == obs.window.window.ax
      else { throw Refusal.stale }
      try obs.requireDelivered(draft.element.id)
      switch call.kind {
      case .invoke: break
      case .performAction:
        try demand(p["action"] as? String == kAXPressAction && p["argument"] == nil)
      case .click:
        try demand((p["mouseButton"] as? String ?? "left") == "left"
          && (p["clickCount"] as? Int ?? 1) == 1 && p["holdMs"] == nil
          && (p["modifiers"] as? [String] ?? []).isEmpty)
      default: throw Refusal.forbidden
      }
      defer { retireObservation(target) }
      let now = ActivityTracker.stamp(access)
      return try tracker.withReview(access, original: stamp, current: now, step: sampleStep, check: check) {
        let activity = try SubmissionActivity(access, prepared: stamp.count, step: sampleStep)
        func validate() throws {
          try check()
          try demand(.now < min(deadline, obs.expires))
          try obs.window.check()
          try obs.checkTreePath(draft.element)
          try draft.element.validate()
          try draft.check()
        }
        try validate()
        try access.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity.count) {
          try validate()
          try access.checkDispatch(lease, epoch: call.epoch, action: call.operation, activity: activity.count)
          guard AXUIElementPerformAction(draft.element.control.node, kAXPressAction as CFString) == .success
          else { throw Refusal.unconfirmed }
        }
        do {
          try activity.checkRead(access, lease: lease, epoch: call.epoch)
          try obs.window.check()
          let status = try draft.marker().proof(after: draft.state)
          try activity.checkRead(access, lease: lease, epoch: call.epoch)
          guard status == "accepted" else { throw Refusal.unconfirmed }
          return ["dispatched": true]
        } catch { throw Refusal.unconfirmed }
      }
    }
  }
#endif
