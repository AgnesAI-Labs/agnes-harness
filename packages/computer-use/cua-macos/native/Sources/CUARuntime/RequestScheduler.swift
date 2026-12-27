import CUADomain
import Foundation

/// One execution slot per login. Only work requests enter it. Control,
/// pairing and cleanup never wait behind Accessibility or screen capture.
package final class RequestScheduler {
  package struct Timeout: Error { package init() {} }
  package struct Ticket: Equatable {
    fileprivate let owner: String
    package let received: ContinuousClock.Instant
    fileprivate let id = UUID()
  }

  private let condition = NSCondition()
  private let now: () -> ContinuousClock.Instant
  private var active: (ticket: Ticket, end: ContinuousClock.Instant, cancelled: Bool)?
  private var isolated = false
  private var pinned: String?
  private var rotation = [String]()
  private var queues = [String: [Ticket]]()
  private enum Phase { case paused, ready }
  private var phases = [UUID: Phase]()
  private var count = 0

  package init(now: @escaping () -> ContinuousClock.Instant = { .now }) {
    self.now = now
  }

  package var waiting: Int { condition.withLock { count } }

  package var unsafe: Bool { condition.withLock { isolated } }

  // Only the authenticated connection occupying the slot can start a hold.
  // Cancel drops waiting work, never the pin. Only verified cleanup frees it.
  package func pin(_ owner: String) -> Bool {
    condition.withLock {
      guard !isolated, let active, active.ticket.owner == owner, !active.cancelled,
        pinned == nil else { return false }
      pinned = owner
      return true
    }
  }

  package func unpin(_ owner: String, confirmed: Bool) {
    condition.withLock {
      guard pinned == owner else { return }
      isolated = isolated || !confirmed
      pinned = nil
      condition.broadcast()
    }
  }

  private func checkCapacity(_ owner: String) throws {
    guard count < 64, (queues[owner]?.count ?? 0) < 8 else { throw LeaseBusy() }
  }

  // Account for buffered frames immediately, before their owner's previous
  // request has finished. A buffered frame does not hold up the rotation.
  package func enqueue(_ owner: String) throws -> Ticket {
    try condition.withLock { try buffer(owner) }
  }

  private func buffer(_ owner: String) throws -> Ticket {
    guard !isolated else { throw Refusal.unavailable }
    try checkCapacity(owner)
    let ticket = Ticket(owner: owner, received: now())
    queues[owner, default: []].append(ticket)
    count += 1
    return ticket
  }

  package func enter(_ owner: String, deadline: ContinuousClock.Instant) throws -> Ticket {
    try condition.withLock { try acquire(buffer(owner), deadline: deadline) }
  }

  package func enter(_ ticket: Ticket, deadline: ContinuousClock.Instant) throws -> Ticket {
    try condition.withLock {
      guard phases[ticket.id] == nil else { throw CancellationError() }
      return try acquire(ticket, deadline: deadline)
    }
  }

  /// Before dispatch only. The caller bounds the off-slot wait and rechecks
  /// idle and authority after each successful return. Keep the original leave.
  package func yieldWhileWaiting(
    _ ticket: Ticket, deadline: ContinuousClock.Instant, wait: () throws -> Void
  ) throws {
    let end = try condition.withLock {
      guard let current = active, current.ticket == ticket else { throw CancellationError() }
      defer { releaseSlot(ticket.owner) }
      guard !isolated else { throw Refusal.unavailable }
      guard !current.cancelled else { throw CancellationError() }
      let end = min(current.end, deadline)
      guard now() < end else { throw Timeout() }
      guard pinned == nil else { throw LeaseBusy() }
      try checkCapacity(ticket.owner)
      // Reserve the original FIFO position atomically with releasing the slot.
      // Cancellation can now remove this ticket even before wait starts.
      queues[ticket.owner, default: []].insert(ticket, at: 0)
      count += 1
      phases[ticket.id] = .paused
      return end
    }

    do {
      try wait()
    } catch {
      discard(ticket)
      throw error
    }
    _ = try condition.withLock { try acquire(ticket, deadline: end) }
  }

  // Only a ready head competes. Buffered successors must neither pass a
  // paused request nor block other connections while it is off-slot.
  private func updateRotation(_ owner: String) {
    if let head = queues[owner]?.first, phases[head.id] == .ready {
      if !rotation.contains(owner) { rotation.append(owner) }
    } else {
      rotation.removeAll { $0 == owner }
    }
  }

  private func acquire(_ ticket: Ticket, deadline: ContinuousClock.Instant) throws -> Ticket {
    let end = min(deadline, ticket.received + .seconds(5))
    let owner = ticket.owner
    guard queues[owner]?.contains(ticket) == true else { throw CancellationError() }
    phases[ticket.id] = .ready
    updateRotation(owner)
    defer { remove(ticket) }
    while true {
      guard !isolated else { throw Refusal.unavailable }
      guard queues[owner]?.contains(ticket) == true else { throw CancellationError() }
      let time = now()
      guard time < end else { throw Timeout() }
      if active == nil && (pinned ?? rotation.first) == owner && queues[owner]?.first == ticket {
        active = (ticket, end, false)
        return ticket
      }
      let remaining = time.duration(to: end).components
      let seconds = Double(remaining.seconds) + Double(remaining.attoseconds) / 1e18
      _ = condition.wait(until: Date(timeIntervalSinceNow: min(0.1, seconds)))
    }
  }

  // Release-only frames bypass enter but still consume their buffered ticket.
  package func discard(_ ticket: Ticket) {
    condition.withLock { remove(ticket) }
  }

  private func remove(_ ticket: Ticket) {
    let owner = ticket.owner
    phases[ticket.id] = nil
    guard let index = queues[owner]?.firstIndex(of: ticket) else { return }
    queues[owner]?.remove(at: index)
    count -= 1
    if queues[owner]?.isEmpty == true { queues[owner] = nil }
    updateRotation(owner)
    condition.broadcast()
  }

  private func releaseSlot(_ owner: String) {
    active = nil
    rotation.removeAll { $0 == owner }
    updateRotation(owner)
    condition.broadcast()
  }

  package func leave(_ ticket: Ticket, isolated unsafe: Bool = false) {
    condition.withLock {
      guard active?.ticket == ticket else { return }
      isolated = isolated || unsafe
      releaseSlot(ticket.owner)
    }
  }

  package func cancel(_ owner: String) {
    condition.withLock {
      if active?.ticket.owner == owner { active?.cancelled = true }
      let removed = queues.removeValue(forKey: owner) ?? []
      for ticket in removed { phases[ticket.id] = nil }
      count -= removed.count
      rotation.removeAll { $0 == owner }
      condition.broadcast()
    }
  }
}
