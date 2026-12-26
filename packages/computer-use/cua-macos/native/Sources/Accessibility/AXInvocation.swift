import AppKit
import os

// One authenticated request. Only the ordinary invoke executor selects a
// default action. Special document creation has its own dispatch and readback.
final class AXInvocation: Sendable {
  @TaskLocal static var current: AXInvocation?

  struct Binding: Equatable, Sendable {
    let digest: String
    let action: String?

    init?(_ call: MethodCall) {
      guard let digest = call.axBinding else { return nil }
      self.digest = digest
      action = call.params["action"] as? String
    }
  }

  struct Failure: Error {
    let binding: Binding
    let status: Int32?
    let code: String
    let cancelled: Bool

    fileprivate init(binding: Binding, status: AXError?, error: Error) {
      self.binding = binding
      self.status = status?.rawValue
      cancelled = error is CancellationError || error as? Refusal == .controlLost
      if error as? Refusal == .cleanupFailed {
        code = "CLEANUP_FAILED"
      } else if status == .success && (binding.action == nil || error as? Refusal == .unconfirmed) {
        code = "READBACK_FAILED"
      } else {
        code = "UNKNOWN_OUTCOME"
      }
    }
  }

  enum Readback: String { case unconfirmed, mismatch, verified }
  enum State {
    case ready, selected(String), calling(String), returned(String, AXError, Readback)
  }
  private let state = OSAllocatedUnfairLock(initialState: State.ready)
  let binding: Binding

  init?(_ call: MethodCall) {
    guard let binding = Binding(call) else { return nil }
    self.binding = binding
  }

  func matches(_ call: MethodCall) -> Bool {
    binding == Binding(call)
  }

  var defaultState: State? {
    binding.action == nil ? state.withLock { $0 } : nil
  }

  func select(_ call: MethodCall, mechanism: String) throws {
    guard call.kind == .invoke, matches(call),
      mechanism == kAXPressAction || mechanism == kAXPickAction else { throw Refusal.stale }
    try state.withLock { state in
      guard case .ready = state else { throw Refusal.unconfirmed }
      state = .selected(mechanism)
    }
  }

  // Never run an AX call under the state lock. A missing return code cannot
  // prove that the operation was refused before reaching the application.
  private func dispatch(_ action: String, _ send: () throws -> AXError) throws -> AXError {
    try Task.checkCancellation()
    try state.withLock { state in
      switch state {
      case .ready where binding.action != nil: break
      case .selected(let expected) where expected == action: break
      default: throw Refusal.unconfirmed
      }
      state = .calling(action)
    }
    let status = try send()
    state.withLock { $0 = .returned(action, status, .unconfirmed) }
    return status
  }

  static func perform(_ mechanism: String = kAXPressAction, _ send: () throws -> AXError) throws {
    guard current?.binding.action != "AXZoomWindow" else { throw Refusal.forbidden }
    let status: AXError
    if let current { status = try current.dispatch(current.binding.action ?? mechanism, send) }
    else { status = try send() }
    guard status == .success else { throw Refusal.unconfirmed }
  }

  // Snapshot buttons have no toggle readback. Keep the original AX failure
  // on the signed request without manufacturing evidence of a verified effect.
  static func checkSnapshotAction(_ call: MethodCall, _ status: AXError) throws {
    if status == .success { return }
    if status == .apiDisabled { throw AXPermissionDenied() }
    guard call.kind == .invoke, let current, current.matches(call) else { throw Refusal.unconfirmed }
    throw Failure(binding: current.binding, status: status, error: Refusal.unconfirmed)
  }

  func recordDefaultReadback(_ mechanism: String, matches: Bool) throws {
    guard binding.action == nil else { return }
    try state.withLock { state in
      guard case .returned(let action, .success, .unconfirmed) = state, action == mechanism
      else { throw Refusal.unconfirmed }
      state = .returned(action, .success, matches ? .verified : .mismatch)
    }
  }

  static func zoom(_ send: () throws -> AXError) throws {
    guard let current, current.binding.action == "AXZoomWindow" else { throw Refusal.forbidden }
    let status = try current.dispatch("AXZoomWindow", send)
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
      guard case .returned(let action, let status, .unconfirmed) = state,
        status == .success || status == .attributeUnsupported else { throw Refusal.unconfirmed }
      state = .returned(action, status, .verified)
    }
  }

  func payload(_ result: Any) throws -> Object {
    switch state.withLock({ $0 }) {
    case .ready:
      // No default and special document creation do not select this route.
      // Named disclosure commands may write an attribute instead.
      if let action = binding.action, action != "expand", action != "collapse",
        (result as? Object)?["dispatched"] as? Bool == true { throw Refusal.unconfirmed }
      return ["result": result]
    case .selected, .calling: throw Refusal.unconfirmed
    case .returned(_, let status, let readback):
      guard binding.action == "AXZoomWindow" ? readback == .verified : status == .success,
        (result as? Object)?["dispatched"] as? Bool == true
      else { throw Refusal.unconfirmed }
      if binding.action == nil && readback != .verified { throw Refusal.unconfirmed }
      return ["result": result, "axCode": status.rawValue]
    }
  }

  func failure(_ error: Error) -> Failure? {
    let status: AXError?
    switch state.withLock({ $0 }) {
    case .ready, .selected: return nil
    case .calling: status = nil
    case .returned(_, let value, _): status = value
    }
    return Failure(binding: binding, status: status, error: error)
  }
}
