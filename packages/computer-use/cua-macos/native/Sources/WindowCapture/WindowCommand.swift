import Foundation

struct WindowCommand {
  let lease, operation, action, target: String
  let epoch: Int
  let mechanism: WindowOperation
  var deadline: ContinuousClock.Instant
  var argument: WindowLayout.Argument? = nil
  var reopenFocus = false

  func run(access: SessionFence, activity: Int, resolve: () throws -> WindowOperation,
    send: (WindowAttempt) throws -> Void) throws -> WindowAttempt {
    let attempt = WindowAttempt()
    try access.check(lease, epoch)
    try access.checkInput(activity)
    try Task.checkCancellation()
    if action == "show" {
      guard [.satisfied, .restore, .restoreElsewhere, .unhide, .reopen].contains(mechanism) else { throw Refusal.forbidden }
    }
    guard try resolve() == mechanism, deadline > .now else { throw Refusal.stale }
    if mechanism == .satisfied {
      try access.check(lease, epoch)
      try access.checkInput(activity)
      attempt.focusChanged = false
      if action != "show" { attempt.onCurrentSpace = true }
      return attempt
    }
    try access.dispatch(lease, epoch: epoch, action: operation, activity: activity) {
      do {
        try send(attempt)
        guard attempt.dispatched == true else { throw Refusal.unconfirmed }
        if let layout = WindowLayout(rawValue: action) {
          guard layout.mechanism == mechanism, attempt.verifiedLayout else { throw Refusal.unconfirmed }
        } else {
          let approved = reopenFocus && mechanism == .reopen && attempt.focusChanged == true
            && attempt.receiver == true
          guard attempt.onCurrentSpace == (mechanism != .restoreElsewhere),
            approved || attempt.focusChanged == (mechanism.way == "focus")
          else { throw Refusal.unconfirmed }
        }
      } catch {
        guard attempt.dispatched == false else { throw Refusal.unconfirmed }
        throw error
      }
    }
    return attempt
  }
}

// The last pre-send check, the OS call and postcondition reads are distinct
// boundaries. Never turn a lost acknowledgement into a reason to send again.
final class WindowAttempt {
  // Drop the pre-call proof at the OS boundary. Only a reply can attest dispatch.
  var dispatched: Bool? = false
  var feedback: WindowIdentity?
  var verifiedLayout = false
  var bounds: CGRect?
  var receiver: Bool?
  var focusChanged: Bool?
  var onCurrentSpace: Bool?
}
