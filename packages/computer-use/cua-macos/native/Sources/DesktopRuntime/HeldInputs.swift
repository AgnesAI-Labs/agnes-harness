import Foundation

/// One guardian per authenticated connection. A route retains the original
/// directed recipient and its independent release watcher, never a new hit test.
final class HeldInputs {
  enum Input: Hashable {
    case key(String)
    case button(String)

    fileprivate var modifier: Bool {
      if case .key(let name) = self { return ["meta", "ctrl", "alt", "shift"].contains(name) }
      return false
    }

    fileprivate var button: Bool {
      if case .button = self { return true }
      return false
    }
  }

  struct Route {
    let down: () -> Bool
    let alive: () -> Bool
    let heartbeat: () -> Void
    let release: () -> Bool
  }

  private final class Press {
    let input: Input
    let route: Route
    let timer = DispatchSource.makeTimerSource(queue: .global(qos: .userInteractive))
    init(_ input: Input, _ route: Route) {
      self.input = input
      self.route = route
    }
  }

  // The public scope may omit a window. The actual down always has a
  // verified window, and only its original watcher may release it.
  private enum Scope: Equatable {
    case application
    case window(String)
  }

  private struct Batch {
    let target: String
    let scope: Scope
    let marker: ResumeMarker
    let token: UUID
    let until: ContinuousClock.Instant
    let generation: Int
  }

  let markerOwner = UUID()
  private let scheduler: RequestScheduler?
  private let connection: String
  private let now: () -> ContinuousClock.Instant
  private let queue = DispatchQueue(label: "agh.input.guardian", qos: .userInteractive)
  private var batch: Batch?
  private var presses = [Press]()
  private var released = [Input: Scope]()

  // The event monitor and stop lane must be able to interrupt a pending
  // post without waiting for the serial guardian or the work scheduler.
  private let lock = NSLock()
  private var generation = 0
  private var isolated = false
  var blocked: Bool { lock.withLock { isolated } }

  init(now: @escaping () -> ContinuousClock.Instant) {
    self.now = now
    #if DEBUG || AGH_RELEASE
      let context = ConnectionContext.current
      connection = context?.connectionId ?? ""
      scheduler = context?.scheduler
    #else
      connection = ""
      scheduler = nil
    #endif
  }

  private var current: Bool {
    guard let batch else { return !blocked }
    return now() < batch.until && lock.withLock { !isolated && batch.generation == generation }
  }

  func inputs(target: String) throws -> Set<Input> {
    try queue.sync {
      guard current, batch == nil || batch?.target == target else { throw Refusal.stale }
      return Set(presses.map(\.input))
    }
  }

  private func permits(_ input: Input) -> Bool {
    guard !presses.contains(where: { $0.input == input }) else { return false }
    if input.modifier { return presses.allSatisfy { $0.input.modifier } }
    if case .button(let button) = input, !["left", "right", "middle"].contains(button) {
      return false
    }
    return !presses.contains { !$0.input.modifier && $0.input.button == input.button }
  }

  // Bound both a stuck OS post and a missing up acknowledgement. A late
  // completion has no access to the marker, owner pin or isolation flag.
  private final class Reply {
    let done = DispatchSemaphore(value: 0)
    var value = false
  }

  private func bounded(_ operation: @escaping () -> Bool) -> Bool? {
    let reply = Reply()
    DispatchQueue.global(qos: .userInteractive).async {
      reply.value = operation()
      reply.done.signal()
    }
    guard reply.done.wait(timeout: .now() + .milliseconds(350)) == .success else { return nil }
    return reply.value
  }

  fileprivate func hold(target: String, application: Bool, input: Input, marker: ResumeMarker, route: Route,
    ready: @escaping () -> Bool, live: @escaping () -> Bool) -> KeyGuardian.Result
  {
    guard !application || !input.button else { return .refused }
    let scope: Scope = application ? .application : .window(target)
    let start = lock.withLock { generation }
    guard ready(), route.alive() else { return .refused }
    return queue.sync {
      guard let scheduler, !target.isEmpty, current, permits(input),
        batch == nil || (batch?.target == target && batch?.scope == scope),
        lock.withLock({ start == generation })
      else { return .refused }
      if batch == nil {
        guard scheduler.pin(connection) else { return .refused }
        do {
          let token = try marker.beginPress(owner: markerOwner)
          batch = Batch(target: target, scope: scope, marker: marker, token: token, until: now() + .seconds(5),
            generation: start)
          // Independent of recipient checks, which can stall in WindowServer.
          queue.asyncAfter(deadline: .now() + .seconds(5)) { [weak self] in
            if self?.batch?.token == token { self?.finishAll() }
          }
        } catch {
          lock.withLock { isolated = true }
          scheduler.unpin(connection, confirmed: false)
          return .isolated
        }
      }
      guard let batch else { return .refused }
      let press = Press(input, route)
      let timer = press.timer
      let until = batch.until
      timer.schedule(deadline: .now() + .milliseconds(8), repeating: .milliseconds(8))
      timer.setEventHandler { [weak self, weak press] in
        guard let self, let press, !press.timer.isCancelled else { return }
        guard now() < until, live(), route.alive() else {
          press.timer.cancel()
          queue.async { [self] in
            if self.presses.contains(where: { $0 === press }) { self.finishAll() }
          }
          return
        }
        if !press.timer.isCancelled { route.heartbeat() }
      }
      released[input] = nil
      presses.append(press)
      let posted = bounded { [self] in
        guard ready(), lock.withLock({ !isolated && generation == start }) else { return false }
        return route.down()
      }
      timer.resume()
      if posted == nil { lock.withLock { isolated = true } }
      guard posted == true, current else {
        finishAll()
        return blocked ? .isolated : .interrupted
      }
      return .completed
    }
  }

  fileprivate func release(target: String?, input: Input) -> KeyGuardian.Result {
    queue.sync {
      guard !blocked else { return .isolated }
      let scope = target.map(Scope.window) ?? .application
      guard batch?.scope == scope, let index = presses.firstIndex(where: { $0.input == input })
      else { return released[input] == scope ? .completed : .refused }
      // Later routes captured these modifier flags. Release dependents
      // first so an out-of-order up cannot leave a different chord active.
      if input.modifier {
        while presses.count > index + 1 { finish(presses.count - 1) }
      }
      finish(index)
      if !current { finishAll() }
      return blocked ? .isolated : .completed
    }
  }

  private func finish(_ index: Int) {
    guard let batch else { return }
    let press = presses.remove(at: index)
    press.timer.cancel()
    if bounded(press.route.release) == true {
      released[press.input] = batch.scope
    } else {
      lock.withLock { isolated = true }
    }
    guard presses.isEmpty else { return }
    if !blocked {
      do { try batch.marker.endPress(batch.token) }
      catch { lock.withLock { isolated = true } }
    }
    self.batch = nil
    scheduler?.unpin(connection, confirmed: !blocked)
  }

  private func finishAll() {
    while !presses.isEmpty { finish(presses.count - 1) }
  }

  func interrupt() {
    let interrupted = lock.withLock {
      generation += 1
      return generation
    }
    queue.async { [self] in
      if let batch, batch.generation < interrupted { finishAll() }
    }
  }

  func releaseAll() -> Bool {
    interrupt()
    return queue.sync { !blocked && batch == nil }
  }

  func forgetReleases() { queue.sync { released.removeAll() } }
}

extension SessionFence {
  func hold(_ owner: KeyGuardian.Owner, activity: Int, target: String, application: Bool = false, input: HeldInputs.Input,
    route: HeldInputs.Route) -> KeyGuardian.Result
  {
    guard let pressMarker, !keys.blocked else { return .refused }
    return held.hold(target: target, application: application, input: input, marker: pressMarker, route: route,
      ready: { [weak self] in self?.holding(owner, activity: activity) == true },
      live: { [weak self] in self?.holdingLease(owner, target: target, activity: activity) == true })
  }

  func releaseHeld(lease: String, epoch: Int, target: String?,
    input: HeldInputs.Input) -> KeyGuardian.Result
  {
    guard (try? check(lease, epoch)) != nil else { return .refused }
    return held.release(target: target, input: input)
  }
}
