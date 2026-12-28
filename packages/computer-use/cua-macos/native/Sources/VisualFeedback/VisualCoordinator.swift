import AppKit
import CUADomain

// A capability created by the scheduler, never decoded from a tool request.
// Object identity also fences late completions with reused action IDs.
final class VisualSlot {
  let connection, turn, lease, actionID: String
  let epoch: Int
  let fence: SessionFence

  fileprivate init(_ connection: String, _ turn: String, _ fence: SessionFence,
    _ lease: String, _ epoch: Int, _ actionID: String)
  {
    self.connection = connection
    self.turn = turn
    self.fence = fence
    self.lease = lease
    self.epoch = epoch
    self.actionID = actionID
  }
}

final class VisualStream {
  let slot: VisualSlot
  let target: VisualTarget
  fileprivate let visible: () -> Bool
  fileprivate var expires: ContinuousClock.Instant
  fileprivate var renewal: ContinuousClock.Instant?
  fileprivate var pending: VisualFeedbackAction?
  fileprivate var hidden = false
  fileprivate var lit = false
  fileprivate var seq = 0

  fileprivate init(_ slot: VisualSlot, _ target: VisualTarget,
    expires: ContinuousClock.Instant, visible: @escaping () -> Bool)
  {
    self.slot = slot
    self.target = target
    self.expires = expires
    self.visible = visible
  }
}

/// Receives authorized drawing instructions. Production routes each connection to its
/// authenticated work lane; tests substitute a recorder.
protocol VisualPresenting: AnyObject {
  func deliver(connection: String?, event: VisualFeedbackAction)
}

// The control lane swaps ownership synchronously. Neither AX verification
// nor AppKit runs under this lock or in the dispatch/guardian path.
final class VisualCoordinator {
  static let shared = VisualCoordinator(now: { .now }, live: true)
  private let lock = NSLock()
  private let worker = DispatchQueue(label: "agh.visual.verify", qos: .utility)
  private let now: () -> ContinuousClock.Instant
  private let live: Bool
  private let presenter: VisualPresenting?
  private var sinks: [String: (VisualFeedbackAction) -> Void] = [:]
  private struct Turn {
    let id: String
    var until: ContinuousClock.Instant
    var enabled = true
  }
  private var turns = [String: Turn]()
  private var enabled = true
  private var owner: VisualSlot?
  private var stream: VisualStream?
  private var nextSequence = 0

  init(now: @escaping () -> ContinuousClock.Instant, live: Bool = false, presenter: VisualPresenting? = nil) {
    self.now = now
    self.live = live
    self.presenter = presenter
  }

  func register(connection: String, sink: @escaping (VisualFeedbackAction) -> Void) {
    lock.withLock { sinks[connection] = sink }
  }

  func unregister(connection: String) {
    _ = lock.withLock { sinks.removeValue(forKey: connection) }
  }

  private func emit(connection: String?, _ event: VisualFeedbackAction) {
    if let presenter {
      presenter.deliver(connection: connection, event: event)
      return
    }
    if let connection, let sink = lock.withLock({ sinks[connection] }) {
      sink(event)
      return
    }
    if case .clearAll = event {
      let all = lock.withLock { Array(sinks.values) }
      for sink in all { sink(event) }
    }
  }

  private func clearSlot(_ slot: VisualSlot?) {
    guard let slot else { return }
    emit(connection: slot.connection, .clear(owner: slot.turn))
  }

  func beginTurn(connection: String, turn: String) {
    let prior = lock.withLock { () -> VisualSlot? in
      let previous = owner?.connection == connection && owner?.turn != turn ? resetLocked() : nil
      if turns[connection]?.id != turn {
        turns[connection] = Turn(id: turn, until: now() + .milliseconds(650))
      }
      return previous
    }
    clearSlot(prior)
  }

  func endTurn(connection: String, turn: String) {
    let prior = lock.withLock { () -> VisualSlot? in
      guard turns[connection]?.id == turn else { return nil }
      turns[connection] = nil
      if owner?.connection == connection { return resetLocked() }
      return nil
    }
    clearSlot(prior)
  }

  func disconnect(connection: String) {
    let prior = lock.withLock { () -> VisualSlot? in
      turns[connection] = nil
      if owner?.connection == connection { return resetLocked() }
      return nil
    }
    clearSlot(prior)
  }

  func setEnabled(_ value: Bool) {
    let clearAll = lock.withLock { () -> Bool in
      enabled = value
      if !enabled {
        _ = resetLocked()
        return true
      }
      return false
    }
    if clearAll { emit(connection: nil, .clearAll) }
  }

  // A control message belongs to one Host connection. Only that connection
  // can retire its slot, even when several Hosts watch the same preference.
  func setEnabled(_ value: Bool, connection: String, turn: String) {
    let prior = lock.withLock { () -> VisualSlot? in
      guard turns[connection]?.id == turn else { return nil }
      turns[connection]?.enabled = value
      if !value, owner?.connection == connection, owner?.turn == turn { return resetLocked() }
      return nil
    }
    clearSlot(prior)
  }

  // Call for every newly granted execution slot, even discovery/launch.
  func acquire(connection: String, turn: String, fence: SessionFence, lease: String,
    epoch: Int, actionID: String)
  {
    let prior = lock.withLock { () -> VisualSlot? in
      let prior = owner
      let time = now()
      // ConnectionContext uses -1 for a lease probe with no cancelEpoch.
      // A same-owner post-read probe supplies no new authority or lifetime.
      if epoch == -1, !actionID.isEmpty, let prior, prior.connection == connection,
        prior.turn == turn, prior.fence === fence, prior.lease == lease,
        let current = turns[connection], current.id == turn, time < current.until
      { return nil }
      var clear: VisualSlot?
      if let prior, prior.connection != connection || prior.turn != turn {
        clear = resetLocked()
      } else if epoch == -1 {
        clear = resetLocked()
      }
      guard enabled, !connection.isEmpty, !turn.isEmpty,
        let current = turns[connection], current.id == turn, current.enabled, time < current.until,
        !lease.isEmpty, epoch >= 0, !actionID.isEmpty else {
        if owner?.connection == connection, owner?.turn == turn { clear = resetLocked() ?? clear }
        return clear
      }
      if let prior, prior.connection == connection, prior.turn == turn,
        prior.fence === fence, prior.lease == lease, prior.epoch == epoch,
        prior.actionID == actionID
      {
        return clear
      }
      owner = VisualSlot(connection, turn, fence, lease, epoch, actionID)
      stream = nil
      return clear
    }
    clearSlot(prior)
  }

  func slot(_ fence: SessionFence, lease: String, epoch: Int, actionID: String? = nil) -> VisualSlot? {
    lock.withLock {
      guard let owner, owner.fence === fence, owner.lease == lease, owner.epoch == epoch,
        actionID == nil || owner.actionID == actionID else { return nil }
      return owner
    }
  }

  func clear(_ slot: VisualSlot) {
    let prior = lock.withLock { () -> VisualSlot? in
      guard owner === slot else { return nil }
      return resetLocked()
    }
    clearSlot(prior)
  }

  func keepAlive(connection: String, turn: String) {
    let prior = lock.withLock { () -> VisualSlot? in
      guard let current = turns[connection], current.id == turn else { return nil }
      let time = now()
      let until = time + .milliseconds(650)
      turns[connection]?.until = until
      guard owner?.connection == connection, owner?.turn == turn else { return nil }
      guard time < current.until else { return resetLocked() }
      guard let stream else { return nil }
      guard time < stream.expires else { return resetLocked() }
      // Activity sets an upper bound. It never supplies a visibility proof.
      stream.renewal = until
      return nil
    }
    clearSlot(prior)
  }

  func track(_ slot: VisualSlot, target: VisualTarget, visible: @escaping () -> Bool) -> VisualStream? {
    let next = lock.withLock { () -> VisualStream? in
      guard owner === slot, target.pid > 0, target.window != kCGNullWindowID,
        target.revision > 0, target.rect.isFiniteRect, !target.rect.isEmpty
      else { return nil }
      guard let current = turns[slot.connection], current.id == slot.turn,
        enabled, current.enabled, now() < current.until else { return nil }
      let created = VisualStream(slot, target, expires: current.until, visible: visible)
      stream = created
      return created
    }
    if let next, live { worker.async { self.verify(next) } }
    return next
  }

  // Present a point for a direct element action that was resolved from a fresh state snapshot.
  // The point is in the target window's top-left coordinate space.
  func present(_ slot: VisualSlot, window: CGWindowID, pid: pid_t, at point: CGPoint,
    gesture: VisualGesture, activity: Int)
  {
    let allowed = lock.withLock { () -> (String, Int)? in
      guard owner === slot, window != kCGNullWindowID, pid > 0,
        let current = turns[slot.connection], current.id == slot.turn,
        enabled, current.enabled, now() < current.until else { return nil }
      nextSequence += 1
      return (slot.turn, nextSequence)
    }
    guard let allowed else { return }
    do {
      try slot.fence.check(slot.lease, slot.epoch)
      try slot.fence.requireControl()
      guard slot.fence.activity == activity else { return }
    } catch { return }
    emit(connection: slot.connection, .light(window: UInt32(window), owner: allowed.0))
    emit(
      connection: slot.connection,
      .point(window: UInt32(window), owner: allowed.0, sequence: allowed.1,
        x: Double(point.x), y: Double(point.y), gesture: gesture))
  }

  func light(_ slot: VisualSlot, window: CGWindowID, pid: pid_t, activity: Int) {
    let allowed = lock.withLock { () -> String? in
      guard owner === slot, window != kCGNullWindowID, pid > 0,
        let current = turns[slot.connection], current.id == slot.turn,
        enabled, current.enabled, now() < current.until else { return nil }
      return slot.turn
    }
    guard let allowed else { return }
    do {
      try slot.fence.check(slot.lease, slot.epoch)
      try slot.fence.requireControl()
      guard slot.fence.activity == activity else { return }
    } catch { return }
    emit(connection: slot.connection, .light(window: UInt32(window), owner: allowed))
  }

  func post(_ source: VisualStream, seq: Int? = nil, point: CGPoint, event: VisualEvent) {
    let time = now()
    let allowed = lock.withLock {
      () -> VisualFeedbackAction? in
      guard stream === source, time < source.expires, source.seq < Int.max else { return nil }
      let next = seq ?? (source.seq + 1)
      guard next > source.seq else { return nil }
      source.seq = next
      guard !source.hidden, let local = source.target.local(point) else { return nil }
      let gesture: VisualGesture
      switch event {
      case .move: gesture = .move
      case .click(let count, let holdMs): gesture = .click(count: count, hold: holdMs)
      case .drag(let to, let durationMs):
        let end = CGPoint(x: to.x - source.target.rect.minX, y: to.y - source.target.rect.minY)
        gesture = .drag(to: end, milliseconds: durationMs)
      case .release: return nil
      }
      let action = VisualFeedbackAction.point(window: UInt32(source.target.window),
        owner: source.slot.turn, sequence: next, x: Double(local.x), y: Double(local.y), gesture: gesture)
      // A fast AX action can finish before the worker validates its first frame.
      // Never draw early or let an old stream carry a cue into another action.
      guard source.lit else {
        source.pending = action
        return nil
      }
      return action
    }
    if let allowed { emit(connection: source.slot.connection, allowed) }
  }

  private func takePending(_ source: VisualStream) -> VisualFeedbackAction? {
    lock.withLock {
      guard stream === source, !source.hidden, now() < source.expires else { return nil }
      guard let pending = source.pending else {
        source.lit = true
        return nil
      }
      source.pending = nil
      return pending
    }
  }

  func verify(_ source: VisualStream) {
    let start = now()
    guard lock.withLock({ stream === source }) else { return }
    // Even a late timer must retire a stale drawing. Never probe an expired lease.
    let visible = lock.withLock { start < source.expires } && source.visible()
    var light = false
    var clear: VisualSlot?
    lock.withLock {
      guard stream === source else { return }
      let time = now()
      guard time < source.expires else {
        clear = resetLocked()
        return
      }
      if visible && time < start + .milliseconds(100) {
        if let renewal = source.renewal {
          source.expires = max(renewal, source.expires)
          source.renewal = nil
        }
        source.hidden = false
        light = !source.lit
      } else {
        source.hidden = true
        source.pending = nil
        if source.lit {
          source.lit = false
          clear = source.slot
        }
      }
    }
    if light {
      emit(connection: source.slot.connection, .light(window: UInt32(source.target.window), owner: source.slot.turn))
      // Keep new posts on the pending path until the worker finishes sending
      // the first frame. Hand off to direct posts atomically with the empty
      // check, and never hold the coordinator lock while writing to the Host.
      while let pending = takePending(source) {
        emit(connection: source.slot.connection, pending)
      }
    }
    if let clear {
      emit(connection: clear.connection, .clear(owner: clear.turn))
    }
    if live {
      let still = lock.withLock { stream === source && !source.hidden && now() < source.expires }
      if still {
        worker.asyncAfter(deadline: .now() + .milliseconds(120)) { self.verify(source) }
      }
    }
  }

  private func resetLocked() -> VisualSlot? {
    let prior = owner
    owner = nil
    stream = nil
    return prior
  }
}
