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
  fileprivate var verified: ContinuousClock.Instant?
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

/// Presentation sink for authorized visual feedback. The production sink forwards to the
/// native window overlay on the main actor; tests substitute a recorder.
protocol OverlayPresenting: AnyObject {
  func light(window: CGWindowID, owner: String)
  func point(window: CGWindowID, at point: CGPoint, gesture: OverlayGesture, owner: String, sequence: Int)
  func clear(owner: String)
  func clearAll()
}

final class LiveOverlayPresenter: OverlayPresenting {
  func light(window: CGWindowID, owner: String) {
    Task { @MainActor in WindowOverlay.shared.light(UInt32(window), owner: owner) }
  }
  func point(window: CGWindowID, at point: CGPoint, gesture: OverlayGesture, owner: String, sequence: Int) {
    Task { @MainActor in
      WindowOverlay.shared.showPoint(UInt32(window), at: point, gesture: gesture, owner: owner, sequence: sequence)
    }
  }
  func clear(owner: String) {
    Task { @MainActor in WindowOverlay.shared.clear(owner: owner) }
  }
  func clearAll() {
    Task { @MainActor in WindowOverlay.shared.dismiss() }
  }
}

// The control lane swaps ownership synchronously. Neither AX verification
// nor AppKit runs under this lock or in the dispatch/guardian path.
final class VisualCoordinator {
  static let shared = VisualCoordinator(now: { .now }, live: true)
  private let lock = NSLock()
  private let worker = DispatchQueue(label: "agh.visual.verify", qos: .utility)
  private let now: () -> ContinuousClock.Instant
  private let live: Bool
  private let presenter: OverlayPresenting?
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

  init(now: @escaping () -> ContinuousClock.Instant, live: Bool = false, presenter: OverlayPresenting? = nil) {
    self.now = now
    self.live = live
    self.presenter = presenter ?? (live ? LiveOverlayPresenter() : nil)
  }

  func beginTurn(connection: String, turn: String) {
    let clear = lock.withLock { () -> String? in
      if owner?.connection == connection, owner?.turn != turn {
        return resetLocked()?.turn
      }
      if turns[connection]?.id != turn {
        turns[connection] = Turn(id: turn, until: now() + .milliseconds(650))
      }
      return nil
    }
    if let clear { presenter?.clear(owner: clear) }
  }

  func endTurn(connection: String, turn: String) {
    let clear = lock.withLock { () -> String? in
      guard turns[connection]?.id == turn else { return nil }
      turns[connection] = nil
      if owner?.connection == connection { return resetLocked()?.turn }
      return nil
    }
    if let clear { presenter?.clear(owner: clear) }
  }

  func disconnect(connection: String) {
    let clear = lock.withLock { () -> String? in
      turns[connection] = nil
      if owner?.connection == connection { return resetLocked()?.turn }
      return nil
    }
    if let clear { presenter?.clear(owner: clear) }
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
    if clearAll { presenter?.clearAll() }
  }

  // A control message belongs to one Host connection. Only that connection
  // can retire its slot, even when several Hosts watch the same preference.
  func setEnabled(_ value: Bool, connection: String, turn: String) {
    let clear = lock.withLock { () -> String? in
      guard turns[connection]?.id == turn else { return nil }
      turns[connection]?.enabled = value
      if !value, owner?.connection == connection, owner?.turn == turn { return resetLocked()?.turn }
      return nil
    }
    if let clear { presenter?.clear(owner: clear) }
  }

  // Call for every newly granted execution slot, even discovery/launch.
  func acquire(connection: String, turn: String, fence: SessionFence, lease: String,
    epoch: Int, actionID: String)
  {
    let clear = lock.withLock { () -> String? in
      let prior = owner
      let time = now()
      // ConnectionContext uses -1 for a lease probe with no cancelEpoch.
      // A same-owner post-read probe supplies no new authority or lifetime.
      if epoch == -1, !actionID.isEmpty, let prior, prior.connection == connection,
        prior.turn == turn, prior.fence === fence, prior.lease == lease,
        let current = turns[connection], current.id == turn, time < current.until
      { return nil }
      var clear: String?
      if let prior, prior.connection != connection || prior.turn != turn {
        clear = resetLocked()?.turn
      } else if epoch == -1 {
        clear = resetLocked()?.turn
      }
      guard enabled, !connection.isEmpty, !turn.isEmpty,
        let current = turns[connection], current.id == turn, current.enabled, time < current.until,
        !lease.isEmpty, epoch >= 0, !actionID.isEmpty else {
        if owner?.connection == connection, owner?.turn == turn { clear = resetLocked()?.turn ?? clear }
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
    if let clear { presenter?.clear(owner: clear) }
  }

  func slot(_ fence: SessionFence, lease: String, epoch: Int, actionID: String? = nil) -> VisualSlot? {
    lock.withLock {
      guard let owner, owner.fence === fence, owner.lease == lease, owner.epoch == epoch,
        actionID == nil || owner.actionID == actionID else { return nil }
      return owner
    }
  }

  func clear(_ slot: VisualSlot) {
    let clear = lock.withLock { () -> String? in
      guard owner === slot else { return nil }
      return resetLocked()?.turn
    }
    if let clear { presenter?.clear(owner: clear) }
  }

  func keepAlive(connection: String, turn: String) {
    let clear = lock.withLock { () -> String? in
      guard let current = turns[connection], current.id == turn else { return nil }
      let time = now()
      let until = time + .milliseconds(650)
      turns[connection]?.until = until
      guard owner?.connection == connection, owner?.turn == turn else { return nil }
      guard time < current.until else { return resetLocked()?.turn }
      guard let stream else { return nil }
      guard time < stream.expires else { return resetLocked()?.turn }
      // Activity sets an upper bound. It never supplies a visibility proof.
      stream.renewal = until
      return nil
    }
    if let clear { presenter?.clear(owner: clear) }
  }

  func track(_ slot: VisualSlot, target: VisualTarget, visible: @escaping () -> Bool) -> VisualStream? {
    let next = lock.withLock { () -> VisualStream? in
      guard owner === slot, target.pid > 0, target.window != kCGNullWindowID,
        target.revision > 0, target.rect.isFiniteRect, !target.rect.isEmpty,
        !OverlayPanelRegistry.contains(target.window)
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
  func present(_ slot: VisualSlot, window: CGWindowID, pid: pid_t, at point: CGPoint,
    gesture: OverlayGesture, activity: Int)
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
    presenter?.light(window: window, owner: allowed.0)
    presenter?.point(window: window, at: point, gesture: gesture, owner: allowed.0, sequence: allowed.1)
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
    presenter?.light(window: window, owner: allowed)
  }

  func post(_ source: VisualStream, seq: Int? = nil, point: CGPoint, event: VisualEvent) {
    let time = now()
    let allowed = lock.withLock { () -> (String, Int, OverlayGesture)? in
      guard stream === source, time < source.expires, source.seq < Int.max else { return nil }
      let next = seq ?? (source.seq + 1)
      guard next > source.seq else { return nil }
      source.seq = next
      guard !source.hidden else { return nil }
      guard source.target.local(point) != nil else { return nil }
      let gesture: OverlayGesture
      switch event {
      case .move: gesture = .move
      case .click(let count, let holdMs): gesture = .click(count: count, hold: holdMs)
      case .drag(let to, let durationMs): gesture = .drag(to: to, milliseconds: durationMs)
      case .release: return nil
      }
      return (source.slot.turn, next, gesture)
    }
    guard let allowed else { return }
    presenter?.point(window: source.target.window, at: point, gesture: allowed.2, owner: allowed.0,
      sequence: allowed.1)
  }

  func verify(_ source: VisualStream) {
    let start = now()
    guard lock.withLock({ stream === source && start < source.expires }) else { return }
    let visible = source.visible()
    var light = false
    var clear: String?
    lock.withLock {
      guard stream === source else { return }
      let time = now()
      guard time < source.expires else {
        clear = resetLocked()?.turn
        return
      }
      if visible && time < start + .milliseconds(100) {
        if let renewal = source.renewal {
          source.expires = max(renewal, source.expires)
          source.renewal = nil
        }
        source.hidden = false
        source.verified = start
        if !source.lit {
          source.lit = true
          light = true
        }
      } else {
        source.hidden = true
        if source.lit {
          source.lit = false
          clear = source.slot.turn
        }
      }
    }
    if light { presenter?.light(window: source.target.window, owner: source.slot.turn) }
    if let clear { presenter?.clear(owner: clear) }
    if live {
      let still = lock.withLock { stream === source && !source.hidden && now() < source.expires }
      if still {
        worker.asyncAfter(deadline: .now() + .milliseconds(120)) { self.verify(source) }
      }
    }
  }

  func isFeedbackWindow(_ id: CGWindowID?) -> Bool {
    guard let id else { return false }
    return OverlayPanelRegistry.contains(id)
  }

  private func resetLocked() -> VisualSlot? {
    let prior = owner
    owner = nil
    stream = nil
    return prior
  }
}
