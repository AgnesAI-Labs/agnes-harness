import AppKit
import os

// Installed for the duration of one authenticated, argument-free performAction.
// Attribute writes, AX probes and ordinary invoke calls cannot create this fact.
final class AXInvocation: Sendable {
  @TaskLocal static var current: AXInvocation?

  struct Binding: Equatable, Sendable {
    let operation, tool, reference, revision, action: String
    let epoch, grant: Int

    init?(_ call: MethodCall) {
      guard call.kind == .performAction, !call.sample, call.params["argument"] == nil,
        let name = call.params["action"] as? String,
        let reference = call.actionRef, let revision = call.schemaRevision else { return nil }
      action = name
      operation = call.operation
      tool = call.toolUseId
      self.reference = reference
      self.revision = revision
      epoch = call.epoch
      grant = call.grant
    }
  }

  struct Failure: Error {
    let binding: Binding
    let status: Int32
    let code: String
  }

  private enum State { case ready, calling, returned(AXError, zoomVerified: Bool) }
  private let state = OSAllocatedUnfairLock(initialState: State.ready)
  private let binding: Binding

  init?(_ call: MethodCall) {
    guard let binding = Binding(call) else { return nil }
    self.binding = binding
  }

  func matches(_ call: MethodCall) -> Bool {
    binding == Binding(call)
  }

  // Never run an AX call under the state lock. A missing return code cannot
  // prove that the operation was refused before reaching the application.
  private func dispatch(_ send: () -> AXError) throws -> AXError {
    try state.withLock { state in
      guard case .ready = state else { throw Refusal.unconfirmed }
      state = .calling
    }
    let status = send()
    state.withLock { $0 = .returned(status, zoomVerified: false) }
    return status
  }

  static func perform(_ send: () -> AXError) throws {
    guard current?.binding.action != "AXZoomWindow" else { throw Refusal.forbidden }
    let status: AXError
    if let current { status = try current.dispatch(send) } else { status = send() }
    guard status == .success else { throw Refusal.unconfirmed }
  }

  static func zoom(_ send: () -> AXError) throws {
    guard let current, current.binding.action == "AXZoomWindow" else { throw Refusal.forbidden }
    let status = try current.dispatch(send)
    guard status == .success || status == .attributeUnsupported else { throw Refusal.unconfirmed }
  }

  static func confirmZoom<Window: Equatable>(
    before: (Window, CGSize), after: (Window, CGSize)
  ) throws {
    guard let current, current.binding.action == "AXZoomWindow",
      before.0 == after.0, before.1 != after.1,
      [before.1.width, before.1.height, after.1.width, after.1.height].allSatisfy({ $0.isFinite && $0 > 0 })
    else { throw Refusal.unconfirmed }
    try current.state.withLock { state in
      guard case .returned(let status, false) = state,
        status == .success || status == .attributeUnsupported else { throw Refusal.unconfirmed }
      state = .returned(status, zoomVerified: true)
    }
  }

  func payload(_ result: Any) throws -> Object {
    switch state.withLock({ $0 }) {
    case .ready:
      // Only the legacy disclosure commands may write an attribute instead
      // of invoking an AX action. New native names always need a return code.
      if binding.action != "expand", binding.action != "collapse",
        (result as? Object)?["dispatched"] as? Bool == true { throw Refusal.unconfirmed }
      return ["result": result]
    case .calling: throw Refusal.unconfirmed
    case .returned(let status, let verified):
      guard binding.action == "AXZoomWindow" ? verified : status == .success,
        (result as? Object)?["dispatched"] as? Bool == true
      else { throw Refusal.unconfirmed }
      return ["result": result, "axCode": status.rawValue]
    }
  }

  func failure(_ error: Error) -> Failure? {
    guard case .returned(let status, _) = state.withLock({ $0 }) else { return nil }
    let code: String
    switch error {
    case Refusal.cleanupFailed: code = "CLEANUP_FAILED"
    case Refusal.unconfirmed where status == .success: code = "READBACK_FAILED"
    default: code = "UNKNOWN_OUTCOME"
    }
    return Failure(binding: binding, status: status.rawValue, code: code)
  }
}
