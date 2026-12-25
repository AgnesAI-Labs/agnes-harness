import Foundation
import OSLog

// Keep parameters, labels, receiver identifiers and error text out of OSLog.
final class InputDiagnostic {
  enum Stage: String { case queue, admission, beforeSend, verification, cleanup }
  enum Kind: String { case unknown, keyboard, pointer, held }
  let method: CUAProtocol.Method
  var policy: InputAdmission
  var stage = Stage.queue
  var input = Kind.unknown
  var waited = Duration.zero
  private static let log = Logger(subsystem: "ai.agnes.computer-use", category: "input")

  // Failure sites only. Never log event descriptions, key codes, process IDs
  // or the per-press tag. The caller still gets a fail-closed cleanup result.
  enum ReleaseProblem: String {
    case eventType, eventKey, eventRepeat, eventFlags, eventSender, eventDuplicate, eventOrder, eventDisabled
    case channel, heartbeat, missingDown, invalidDown, unsafeRelease, missingUp, invalidUp
    case targetChanged, keyStillHeld, ackWrite, ackTimeout, ackClosed, invalidAck, workerTimeout
  }

  static func releaseFailure(_ problem: ReleaseProblem) {
    log.error("releaseCheck=\(problem.rawValue, privacy: .public)")
  }

  init(_ call: MethodCall) {
    method = call.kind
    if call.releasesInput { policy = .release; return }
    switch method {
    case .activate: policy = .activate
    case .show, .restoreWindow: policy = .show
    case .sendKeyEvent, .pressKey, .paste: policy = .directedKey
    case .click, .mouseMove, .drag, .scroll, .toggleMouse: policy = .directedPointer
    default: policy = .background
    }
  }

  func summary(dispatched: Bool? = nil, error: Error? = nil) -> String {
    let phase: Stage
    let delivery: String
    let next: String
    switch error {
    case is LaunchAttempt.ReadbackFailure:
      (phase, delivery, next) = (.verification, "sent", "verify")
    case let failure as AXInvocation.Failure:
      let cleanup = failure.code == "CLEANUP_FAILED"
      (phase, delivery, next) = (cleanup ? .cleanup : .verification, "sent", cleanup ? "stop" : "verify")
    case Refusal.cleanupFailed?:
      (phase, delivery, next) = (.cleanup, "unknown", "stop")
    case is RequestScheduler.Timeout:
      (phase, delivery, next) = (.queue, "not_sent", "reobserve")
    case Refusal.unconfirmed?:
      (phase, delivery, next) = (.verification, "may_have_sent", "verify")
    case is UserBusy, is InputYield:
      (phase, delivery, next) = (stage, "not_sent", "wait_user")
    case nil:
      phase = stage
      delivery = dispatched.map { $0 ? "sent" : "not_sent" } ?? "unknown"
      next = "continue"
    default:
      (phase, delivery, next) = (stage, "unknown", "verify")
    }
    let time = waited.components
    let ms = time.seconds * 1000 + time.attoseconds / 1_000_000_000_000_000
    return "method=\(method.rawValue) policy=\(policy.rawValue) stage=\(phase.rawValue) input=\(input.rawValue)"
      + " waitedMs=\(ms) dispatch=\(delivery) next=\(next)"
  }

  func record(dispatched: Bool? = nil, error: Error? = nil) {
    guard waited > .zero || error != nil else { return }
    let line = summary(dispatched: dispatched, error: error)
    Self.log.debug("\(line, privacy: .public)")
  }
}
