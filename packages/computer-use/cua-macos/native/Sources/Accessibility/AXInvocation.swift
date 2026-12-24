import AppKit
import os

// Installed for the duration of one authenticated, argument-free performAction.
// Attribute writes, AX probes and ordinary invoke calls cannot create this fact.
final class AXInvocation: Sendable {
  @TaskLocal static var current: AXInvocation?

  struct Binding: Equatable, Sendable {
    let operation, tool, reference, revision: String
    let epoch, grant: Int

    init?(_ call: MethodCall) {
      guard call.kind == .performAction, !call.sample, call.params["argument"] == nil,
        let reference = call.actionRef, let revision = call.schemaRevision else { return nil }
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

  private enum State { case ready, calling, returned(AXError) }
  private let state = OSAllocatedUnfairLock(initialState: State.ready)
  private let binding: Binding

  init?(_ call: MethodCall) {
    guard let binding = Binding(call) else { return nil }
    self.binding = binding
  }

  // Never run an AX call under the state lock. A missing return code cannot
  // prove that the operation was refused before reaching the application.
  static func perform(_ send: () -> AXError) throws {
    let receipt = current
    try receipt?.state.withLock { state in
      guard case .ready = state else { throw Refusal.unconfirmed }
      state = .calling
    }
    let status = send()
    receipt?.state.withLock { $0 = .returned(status) }
    guard status == .success else { throw Refusal.unconfirmed }
  }

  func payload(_ result: Any) throws -> Object {
    switch state.withLock({ $0 }) {
    case .ready: return ["result": result]
    case .calling: throw Refusal.unconfirmed
    case .returned(let status):
      guard status == .success, (result as? Object)?["dispatched"] as? Bool == true
      else { throw Refusal.unconfirmed }
      return ["result": result, "axCode": status.rawValue]
    }
  }

  func failure(_ error: Error) -> Failure? {
    guard case .returned(let status) = state.withLock({ $0 }) else { return nil }
    let code: String
    switch error {
    case Refusal.cleanupFailed: code = "CLEANUP_FAILED"
    case Refusal.unconfirmed where status == .success: code = "READBACK_FAILED"
    default: code = "UNKNOWN_OUTCOME"
    }
    return Failure(binding: binding, status: status.rawValue, code: code)
  }
}
