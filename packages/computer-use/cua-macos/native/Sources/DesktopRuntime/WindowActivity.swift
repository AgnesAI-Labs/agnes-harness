import AppKit

// A single shared-Helper connection owns these opaque window references.
// Never keep event payloads, key codes, text or pointer coordinates.
final class WindowActivity {
  struct Recipient {
    let pid: pid_t
    let id: CGWindowID?
    let ax: AXUIElement?
    let since: TimeInterval
    init(pid: pid_t, id: CGWindowID?, ax: AXUIElement? = nil,
      since: TimeInterval = ProcessInfo.processInfo.systemUptime) {
      self.since = since
      self.pid = pid
      self.id = id == kCGNullWindowID ? nil : id
      self.ax = ax
    }
  }

  // The shared Helper serializes writes. Snapshot weak peers before taking
  // any connection lock, and never share opaque tokens across connections.
  private static let sharedLock = NSLock()
  private static let peers = NSHashTable<WindowActivity>.weakObjects()
  weak var guardian: KeyGuardian?

  init() {
    Self.sharedLock.withLock { Self.peers.add(self) }
  }

  func didDispatch(_ ref: String) {
    let recipient = lock.withLock {
      if selected == ref, windows[ref] != nil { dispatchedSelection = selectionRevision }
      return windows[ref]
    }
    guard let target = recipient else { return }
    let peers = Self.sharedLock.withLock { Self.peers.allObjects }
    for peer in peers where peer !== self {
      if peer.record(pid: target.pid, id: target.id, targetAX: target.ax) {
        peer.guardian?.cancel()
      }
    }
  }

  private let lock = NSLock()
  private var windows = [String: Recipient]()
  private var changed = Set<String>()
  private var selected: String?
  // Selection can change without user input. Keep it separate from the
  // review counter, since the work lane selects a target after review starts.
  private var selectionRevision = 0
  private var dispatchedSelection: Int?
  private var revision = 0
  private var clicks: UInt32 = 0
  private var reviewing = false
  var count: Int { lock.withLock { revision } }
  var selection: Int { lock.withLock { selectionRevision } }
  func beginDispatch() -> Int {
    lock.withLock {
      dispatchedSelection = nil
      return selectionRevision
    }
  }

  func matches(selection: Int?, activity: Int, verifying: Bool = false) -> Bool {
    lock.withLock {
      guard let selection, activity == revision else { return false }
      if selection == selectionRevision { return selected.map(changed.contains) != true }
      // New-document creation retires its own catalog after didDispatch.
      // Only its result check can cross that single withdrawal, never a hold.
      return verifying && dispatchedSelection == selection && selectionRevision == selection + 1
        && selected == nil && windows.isEmpty
    }
  }

  func stamp() -> ActivityTracker.Stamp {
    lock.withLock {
      .init(count: revision, left: clicks, uptime: ProcessInfo.processInfo.systemUptime)
    }
  }

  var stale: Bool { lock.withLock { selected.map(changed.contains) == true } }
  // Dropping an old token during relisting cannot revive a held route.
  func isStale(_ ref: String, activity: Int? = nil) -> Bool {
    lock.withLock {
      windows[ref] == nil || changed.contains(ref) || (activity != nil && activity != revision)
    }
  }

  func publish(_ next: [String: Recipient]) {
    lock.withLock {
      // A repeated enumeration of the same token must not drop an event
      // still queued on the main run loop.
      var updated = next
      for (ref, prior) in windows {
        guard let fresh = next[ref] else { continue }
        updated[ref] = Recipient(pid: fresh.pid, id: fresh.id, ax: fresh.ax, since: prior.since)
      }
      windows = updated
      changed.formIntersection(next.keys)
      selectionRevision += 1
      selected = nil
      reviewing = false
    }
  }

  func select(_ ref: String?) throws {
    try lock.withLock {
      if let ref, changed.contains(ref) { throw Refusal.stale }
      if selected != ref { selectionRevision += 1 }
      selected = ref
    }
  }

  func review(_ enabled: Bool) { lock.withLock { reviewing = enabled } }
  func desktopClick() {
    lock.withLock {
      guard reviewing else { return }
      revision += 1
      clicks &+= 1
    }
  }

  func retireAll() {
    lock.withLock {
      changed.formUnion(windows.keys)
      revision += 1
    }
  }

  // Only positive evidence of another recipient excludes a window. An
  // unknown PID still allows a WindowServer ID to narrow the candidates.
  @discardableResult
  func record(pid: pid_t, id: CGWindowID?, targetAX: AXUIElement? = nil,
    time: TimeInterval = .infinity) -> Bool {
    lock.withLock {
      // A parked sibling can lack a CG number. Only a unique published
      // binding can distinguish it from the numbered recipient.
      var resolved = targetAX
      if resolved == nil, pid > 0, let id, id != kCGNullWindowID {
        let matches = windows.values.filter { $0.pid == pid && $0.id == id && time >= $0.since }
        if matches.count == 1 { resolved = matches[0].ax }
      }
      var active = false
      for (ref, recipient) in windows where time >= recipient.since {
        if pid > 0 && recipient.pid != pid { continue }
        if let id, id != kCGNullWindowID, let known = recipient.id {
          if known != id { continue }
        } else if let resolved, let ax = recipient.ax, !CFEqual(ax, resolved) {
          continue
        }
        changed.insert(ref)
        if ref == selected { active = true }
      }
      if active { revision += 1 }
      return active
    }
  }

  // KeyWatch posts the up from a separate verified process. Its random
  // tag can reach several monitors after the watcher has already exited.
  private struct Release {
    let sender, target: pid_t
    let tag: Int64
    let expires: ContinuousClock.Instant
  }
  private static var releases = [Release]()

  static func registerRelease(sender: pid_t, target: pid_t, tag: Int64) {
    guard sender > 1, target > 0, tag > 0 else { return }
    sharedLock.withLock {
      let now = ContinuousClock.now
      releases.removeAll { $0.expires <= now }
      if releases.count >= 256 { releases.removeFirst() }
      releases.append(Release(sender: sender, target: target, tag: tag, expires: now + .seconds(15)))
    }
  }

  static func isOwn(_ cg: CGEvent?) -> Bool {
    guard let cg, let sender = pid_t(exactly: cg.getIntegerValueField(.eventSourceUnixProcessID)),
      sender > 1 else { return false }
    if sender == getpid() { return true }
    guard cg.type == .keyUp || cg.type == .flagsChanged || cg.type == .leftMouseUp
      || cg.type == .rightMouseUp || cg.type == .otherMouseUp else { return false }
    let tag = cg.getIntegerValueField(.eventSourceUserData)
    let target = cg.getIntegerValueField(.eventTargetUnixProcessID)
    return sharedLock.withLock {
      releases.contains { $0.sender == sender && $0.target == target && $0.tag == tag && $0.expires > .now }
    }
  }

  // Called on the AppKit thread by the existing passive event monitor.
  func receive(_ event: NSEvent, cg: CGEvent?) -> Bool {
    receive(event.type, windowNumber: event.windowNumber, time: event.timestamp, cg: cg)
  }

  func receive(_ type: NSEvent.EventType, windowNumber: Int, time: TimeInterval, cg: CGEvent?) -> Bool {
    guard !Self.isOwn(cg) else { return false }
    let pid = pid_t(exactly: cg?.getIntegerValueField(.eventTargetUnixProcessID) ?? 0) ?? 0
    let id = windowNumber > 0 ? CGWindowID(exactly: windowNumber) : nil
    let timestamp = time > 0 ? time : .infinity
    switch type {
    case .keyDown, .keyUp, .flagsChanged:
      // Focus at delivery time cannot identify the recipient of a queued
      // key. Without its own window number, keep every matching PID candidate.
      return record(pid: pid, id: id, time: timestamp)
    case .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged,
      .rightMouseDragged, .otherMouseDragged, .scrollWheel:
      let raw = cg?.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent)
      return record(pid: pid, id: id ?? raw.flatMap(CGWindowID.init(exactly:)), time: timestamp)
    default:
      return false
    }
  }
}
