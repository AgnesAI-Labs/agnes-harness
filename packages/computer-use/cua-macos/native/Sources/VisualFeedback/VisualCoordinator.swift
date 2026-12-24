import AppKit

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
  fileprivate var verified, since, renewal: ContinuousClock.Instant?
  fileprivate var hidden = false
  fileprivate var seq = 0
  fileprivate var motion = VisualMotion()

  fileprivate init(_ slot: VisualSlot, _ target: VisualTarget,
    expires: ContinuousClock.Instant, visible: @escaping () -> Bool)
  {
    self.slot = slot
    self.target = target
    self.expires = expires
    self.visible = visible
  }

  fileprivate func hide() {
    hidden = true
    since = nil
    verified = nil
    motion = VisualMotion()
  }
}

// The control lane swaps ownership synchronously. Neither AX verification
// nor AppKit runs under this lock or in the dispatch/guardian path.
final class VisualCoordinator {
  static let shared = VisualCoordinator(now: { .now }, live: true)
  private let lock = NSLock()
  private let worker = DispatchQueue(label: "agh.visual.verify", qos: .userInitiated)
  private let now: () -> ContinuousClock.Instant
  private let live: Bool
  private struct Turn {
    let id: String
    var until: ContinuousClock.Instant
    var enabled = true
  }
  private var turns = [String: Turn]()
  private var enabled = true
  private var owner: VisualSlot?
  private var stream: VisualStream?
  private var previous: (target: VisualTarget, point: CGPoint, until: ContinuousClock.Instant)?
  private var panel: CGWindowID?
  var panelID: CGWindowID? { lock.withLock { panel } }

  init(now: @escaping () -> ContinuousClock.Instant, live: Bool = false) {
    self.now = now
    self.live = live
  }

  func beginTurn(connection: String, turn: String) {
    lock.withLock {
      if owner?.connection == connection, owner?.turn != turn { reset() }
      if turns[connection]?.id != turn {
        turns[connection] = Turn(id: turn, until: now() + .milliseconds(650))
      }
    }
  }

  func endTurn(connection: String, turn: String) {
    lock.withLock {
      guard turns[connection]?.id == turn else { return }
      turns[connection] = nil
      if owner?.connection == connection { reset() }
    }
  }

  func disconnect(connection: String) {
    lock.withLock {
      turns[connection] = nil
      if owner?.connection == connection { reset() }
    }
  }

  func setEnabled(_ value: Bool) {
    lock.withLock {
      enabled = value
      if !enabled { reset() }
    }
  }

  // A control message belongs to one Host connection. Only that connection
  // can retire its slot, even when several Hosts watch the same preference.
  func setEnabled(_ value: Bool, connection: String, turn: String) {
    lock.withLock {
      guard turns[connection]?.id == turn else { return }
      turns[connection]?.enabled = value
      if !value, owner?.connection == connection, owner?.turn == turn { reset() }
    }
  }

  // Call for every newly granted execution slot, even discovery/launch.
  func acquire(connection: String, turn: String, fence: SessionFence, lease: String,
    epoch: Int, actionID: String)
  {
    lock.withLock {
      let prior = stream
      let time = now()
      // ConnectionContext uses -1 for a lease probe with no cancelEpoch.
      // A same-owner post-read probe supplies no new authority or lifetime.
      if epoch == -1, !actionID.isEmpty, let prior, prior.slot.connection == connection,
        prior.slot.turn == turn, prior.slot.fence === fence, prior.slot.lease == lease,
        time < prior.expires { return }
      reset()
      guard enabled, !connection.isEmpty, !turn.isEmpty,
        let current = turns[connection], current.id == turn, current.enabled, time < current.until,
        !lease.isEmpty, epoch >= 0, !actionID.isEmpty else { return }
      if let prior, prior.slot.connection == connection, prior.slot.turn == turn,
        prior.slot.lease == lease, prior.slot.epoch == epoch, prior.slot.fence === fence,
        time < prior.expires, let verified = prior.verified, time < verified + .milliseconds(100),
        let last = prior.motion.continuation(at: time)
      {
        previous = (prior.target, last.point, last.until)
      }
      owner = VisualSlot(connection, turn, fence, lease, epoch, actionID)
    }
  }

  func slot(_ fence: SessionFence, lease: String, epoch: Int, actionID: String? = nil) -> VisualSlot? {
    lock.withLock {
      guard let owner, owner.fence === fence, owner.lease == lease, owner.epoch == epoch,
        actionID == nil || owner.actionID == actionID else { return nil }
      return owner
    }
  }

  func clear(_ slot: VisualSlot) {
    lock.withLock { if owner === slot { reset() } }
  }

  func keepAlive(connection: String, turn: String) {
    lock.withLock {
      guard let current = turns[connection], current.id == turn else { return }
      let time = now()
      let until = time + .milliseconds(650)
      turns[connection]?.until = until
      guard owner?.connection == connection, owner?.turn == turn else { return }
      guard time < current.until else { reset(); return }
      guard let stream else { return }
      guard time < stream.expires else { reset(); return }
      // Activity sets an upper bound. It never supplies a visibility proof.
      stream.renewal = until
    }
  }

  func track(_ slot: VisualSlot, target: VisualTarget, visible: @escaping () -> Bool) -> VisualStream? {
    lock.withLock {
      guard owner === slot, target.pid > 0, target.window != kCGNullWindowID,
        target.revision > 0, target.rect.isFiniteRect, !target.rect.isEmpty,
        target.window != panel else { return nil }
      // Sampling may complete long after the scheduler granted the slot.
      // Only the Host can advance this deadline, never the sample itself.
      guard let current = turns[slot.connection], current.id == slot.turn, now() < current.until
      else { reset(); return nil }
      let next = VisualStream(slot, target, expires: current.until, visible: visible)
      if let previous, previous.target == target {
        next.motion.previous = (previous.point, previous.until)
      }
      previous = nil
      stream = next
      if live {
        worker.async { self.verify(next) }
        DispatchQueue.main.async { self.render(next) }
      }
      return next
    }
  }

  func post(_ source: VisualStream, seq: Int? = nil, point: CGPoint, event: VisualEvent) {
    lock.withLock {
      let time = now()
      guard stream === source, time < source.expires, source.seq < Int.max else { return }
      let next = seq ?? (source.seq + 1)
      guard next > source.seq else { return }
      source.seq = next
      guard !source.hidden else { return }
      guard let local = source.target.local(point) else { source.hide(); return }
      source.motion.receive(event, at: local, now: time)
    }
  }

  func verify(_ source: VisualStream) {
    let start = now()
    guard lock.withLock({ stream === source && start < source.expires }) else { return }
    let visible = source.visible()
    lock.withLock {
      guard stream === source else { return }
      let time = now()
      guard time < source.expires else { reset(); return }
      if visible && time < start + .milliseconds(100) {
        if let renewal = source.renewal {
          source.expires = max(renewal, source.expires)
          source.renewal = nil
        }
        source.hidden = false
        source.verified = start
        if source.since == nil { source.since = time }
      } else {
        source.hide()
      }
      if live {
        worker.asyncAfter(deadline: .now() + .milliseconds(40)) { self.verify(source) }
      }
    }
  }

  func frame(reducedMotion: Bool) -> VisualFrame? {
    lock.withLock {
      let time = now()
      guard let stream, time < stream.expires, let verified = stream.verified,
        time < verified + .milliseconds(100), let since = stream.since else { return nil }
      return stream.motion.frame(stream.target, since: since, now: time,
        deadline: min(stream.expires, verified + .milliseconds(100)), reduced: reducedMotion)
    }
  }

  private func reset() {
    owner = nil
    previous = nil
    stream = nil
    if live {
      DispatchQueue.main.async {
        if self.lock.withLock({ self.stream == nil }) { self.overlay?.clear() }
      }
    }
  }

  @MainActor private var overlay: ActionOverlay?

  @MainActor private func render(_ source: VisualStream) {
    guard lock.withLock({ stream === source }) else { return }
    let time = now()
    let expiry = lock.withLock { source.expires }
    guard time < expiry else {
      lock.withLock { if stream === source { reset() } }
      return
    }
    if let frame = frame(reducedMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion) {
      if overlay == nil {
        let view = ActionOverlay { [weak self] in
          guard let self else { return }
          self.lock.withLock { self.reset() }
          self.overlay?.clear()
        }
        let number = view.number
        lock.withLock { panel = number }
        overlay = view
      }
      if lock.withLock({ stream === source }) { overlay?.draw(frame) }
    } else {
      overlay?.clear()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(16)) { self.render(source) }
  }
}
