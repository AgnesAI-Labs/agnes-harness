import Foundation

// Hold the lock for state changes only. Stop must not wait on AX or event posting.
// Local key pairs and watched gestures share cancellation and isolation.
final class KeyGuardian {
  struct Owner: Equatable {
    let lease, action: String
    let epoch: Int
  }
  enum Result: Equatable { case refused, completed, interrupted, isolated }

  private static let releaseBudgetMS = 300

  private let condition = NSCondition()
  private var owner: Owner?
  private var stopped = false
  private var isolated = false

  private let held: HeldInputs?
  init(held: HeldInputs? = nil) { self.held = held }

  var blocked: Bool { condition.withLock { isolated } || held?.blocked == true }

  func cancel(_ action: String? = nil) {
    if action == nil { held?.interrupt() }
    condition.lock()
    defer { condition.unlock() }
    guard let owner, action == nil || action == owner.action else { return }
    stopped = true
    condition.broadcast()
  }

  // Called on loss of the Host before process exit. If cleanup cannot finish
  // the durable marker remains armed even across a SIGKILL of this helper.
  func drain() {
    defer { _ = held?.releaseAll() }
    condition.lock()
    defer { condition.unlock() }
    stopped = true
    condition.broadcast()
    let limit = Date(timeIntervalSinceNow: 0.5)
    while owner != nil && condition.wait(until: limit) {}
  }

  func gesture(
    _ id: Owner, hold: Int, marker: ResumeMarker,
    dragging: Bool = false,
    alive: @escaping () -> Bool, ready: @escaping () -> Bool = { true }, down: @escaping () throws -> Void,
    heartbeat: @escaping () -> Void = {}, endHold: () -> Void = {},
    release: @escaping () -> Bool
  ) -> Result {
    guard (dragging ? PointerRequest.dragDuration : PointerRequest.clickHold).contains(hold)
    else { return .refused }
    return withPress(id, marker) {
      execute(hold, alive, ready, down, heartbeat, endHold, release)
    }
  }

  // A route check can block outside the guardian. Recheck the owner's
  // cancellation after it returns and before each new down. Cleanup must
  // remain possible after cancellation, even if the old focus is gone.
  func press(_ id: Owner, marker: ResumeMarker, alive: () -> Bool,
    ready: () -> Bool = { true }, body: (_ active: () -> Bool) -> Result
  ) -> Result {
    withPress(id, marker) {
      func active() -> Bool {
        !Task.isCancelled && condition.withLock { owner == id && !stopped }
      }
      guard ready(), alive(), active() else { return .refused }
      let result = body(active)
      guard result == .completed else { return result }
      return alive() && active() ? .completed : .interrupted
    }
  }

  // A single stroke never waits for a timer, a tap or a child. Once down
  // starts, cancellation can only change the outcome, never skip cleanup.
  func tap(_ id: Owner, marker: ResumeMarker, alive: () -> Bool,
    ready: () -> Bool = { true }, down: () -> Void, release: () -> Bool
  ) -> Result {
    press(id, marker: marker, alive: alive, ready: ready) { _ in
      var released = false
      do {
        defer { released = release() }
        down()
      }
      return released ? .completed : .isolated
    }
  }

  private func withPress(_ id: Owner, _ marker: ResumeMarker, _ body: () -> Result) -> Result {
    guard held?.blocked != true, condition.withLock({
      guard owner == nil && !isolated else { return false }
      owner = id
      stopped = false
      return true
    }) else { return .refused }
    var result = Result.refused
    defer {
      condition.withLock {
        isolated = result == .isolated
        owner = nil
        condition.broadcast()
      }
    }

    do {
      let token = try marker.beginPress(owner: held?.markerOwner ?? UUID())
      result = body()
      if result != .isolated { try marker.endPress(token) }
    } catch { result = .isolated }
    if result == .isolated { held?.interrupt() }
    return result
  }

  // A timed-out worker can only settle its own flight. It has no access
  // to the marker and cannot revive the owner or clear isolation.
  private final class Flight {
    var deadline: DispatchTime?
    var freshUntil: DispatchTime = .distantFuture
    var ending = false
    var result: Result?
    var settled: DispatchTime?
  }

  private func execute(
    _ hold: Int, _ alive: @escaping () -> Bool, _ ready: @escaping () -> Bool,
    _ down: @escaping () throws -> Void,
    _ heartbeat: @escaping () -> Void, _ endHold: () -> Void,
    _ release: @escaping () -> Bool
  ) -> Result {
    let flight = Flight()
    DispatchQueue.global(qos: .userInteractive).async { [self] in
      let authorized = ready() && alive()
      condition.lock()
      guard authorized && !stopped && !flight.ending else {
        flight.result = .refused
        condition.broadcast()
        condition.unlock()
        return
      }
      // The cancellation boundary is before entering the OS. From here
      // even an unreturned call may already have delivered its down.
      // A zero-duration pair ends immediately after posting. Ending the
      // channel here would cancel the down before beginPost can authorize it.
      flight.deadline = hold == 0 ? .distantFuture : .now() + .milliseconds(hold)
      flight.freshUntil = .now() + KeyWatch.pulseLimit
      condition.broadcast()
      condition.unlock()
      do {
        try down()
      } catch {
        // A very short hold may have closed the socket before the first
        // pulse. Only an explicit pre-post refusal needs no release receipt.
        condition.withLock {
          flight.settled = .now()
          flight.result = error is WatchLink.NotPosted ? .refused : .isolated
          condition.broadcast()
        }
        return
      }
      if hold == 0 {
        condition.withLock {
          flight.deadline = .now()
          condition.broadcast()
        }
      }
      while hold > 0 && !condition.withLock({ flight.ending || stopped }) {
        guard alive() else {
          cancel()
          break
        }
        condition.lock()
        guard !flight.ending && !stopped && DispatchTime.now() < flight.freshUntil else {
          condition.unlock()
          break
        }
        flight.freshUntil = .now() + KeyWatch.pulseLimit
        condition.unlock()
        heartbeat()
        condition.lock()
        if !flight.ending && !stopped {
          _ = condition.wait(until: Date(timeIntervalSinceNow: 0.008))
        }
        condition.unlock()
      }
      let confirmed = release()
      let valid = confirmed && alive()
      condition.withLock {
        flight.settled = .now()
        flight.result = !confirmed ? .isolated : (valid && !stopped ? .completed : .interrupted)
        condition.broadcast()
      }
    }

    condition.lock()
    let launchLimit = DispatchTime.now() + .milliseconds(250)
    while !stopped && flight.result == nil {
      let limit = min(flight.deadline ?? launchLimit, flight.freshUntil)
      guard waitUntil(limit) else { break }
    }
    // A hung post or activity sample must not stretch a long hold. Match
    // the child's pulse budget and never accept a late worker's success.
    let lost =
      flight.freshUntil < (flight.deadline ?? launchLimit)
      && DispatchTime.now() >= flight.freshUntil
    flight.ending = true
    condition.broadcast()
    let started = flight.deadline != nil
    condition.unlock()
    guard started else { return .refused }
    // Stop pulses even if down, verification or activity sampling is stuck.
    // The watcher waits for observed ownership, never merely a timer.
    let limit = DispatchTime.now() + .milliseconds(Self.releaseBudgetMS)
    endHold()
    condition.lock()
    while flight.result == nil && waitUntil(limit) {}
    let settled = flight.settled
    let result = flight.result
    condition.unlock()
    guard !lost, let settled, settled <= limit else {
      InputDiagnostic.releaseFailure(lost ? .heartbeat : .workerTimeout)
      return .isolated
    }
    return result ?? .isolated
  }

  private func waitUntil(_ limit: DispatchTime) -> Bool {
    let now = DispatchTime.now().uptimeNanoseconds
    guard now < limit.uptimeNanoseconds else { return false }
    let delay = Double(limit.uptimeNanoseconds - now) / 1e9
    _ = condition.wait(until: Date(timeIntervalSinceNow: min(delay, 0.02)))
    return true
  }
}
