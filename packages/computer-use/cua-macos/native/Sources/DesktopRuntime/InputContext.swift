import Foundation

// Exists only during a single admitted call. No executable closure or
// reviewed request is persisted while waiting for Host approval.
struct InputContext {
  let lease: String
  let epoch: Int
  let mechanism: String
  let observation: Observation
  let deadline: ContinuousClock.Instant
  let activity: Int
  let fence: SessionFence
  let keyboard: KeyboardPlan?
}

// Prepared only for this request. The same checks run again at each OS send.
struct InputDispatch {
  let call: MethodCall
  let lease: String
  let observation: Observation
  let deadline: ContinuousClock.Instant
  let activity: Int
  let access: SessionFence
  let check: () throws -> Void

  func plan(_ mechanism: String, keyboard: KeyboardPlan? = nil) -> InputContext {
    InputContext(lease: lease, epoch: call.epoch, mechanism: mechanism, observation: observation,
      deadline: deadline, activity: activity, fence: access, keyboard: keyboard)
  }

  func beforeSend() throws {
    try check()
    try demand(.now < deadline)
    try observation.window.check()
    try observation.context.check(observation.window.window)
    if let pages = observation.pages, try observation.window.documentStamp() != pages.document {
      throw Refusal.stale
    }
    try access.checkDispatch(lease, epoch: call.epoch, action: call.operation, activity: activity)
  }

  func send(_ body: () throws -> Bool) throws {
    try access.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
      try beforeSend()
      defer { access.windowActivity?.didDispatch(observation.target) }
      guard try body() else { throw Refusal.unconfirmed }
    }
  }
}
