import AppKit
import Carbon

// The control lane touches only this lock. No AX, image or socket operation
// runs in a critical section. A concurrent cancellation reports the action ID.
final class SessionFence {
  private struct Lease {
    let id: String
    var epoch: Int
    var closed = false
    var action: String?
    var baseline: Int?
    var selection: Int?
  }
  private let lock = NSLock()
  private var lease: Lease?
  let keys: KeyGuardian
  let held: HeldInputs
  let appMode: Bool
  private let desktopControl: DesktopControl?
  private func checkDesktop() throws {
    guard desktopControl?.current != false else {
      invalidate()
      throw Refusal.stale
    }
  }
  let watchLauncher: () -> Process
  private(set) var pressMarker: ResumeMarker?
  func protectKeys(_ marker: ResumeMarker) throws {
    _ = try marker.snapshot()
    pressMarker = marker
  }

  // Independent of the work lane's potentially blocking AX input guard.
  func holding(_ owner: KeyGuardian.Owner, activity: Int) -> Bool {
    guard readActivity() == activity, desktopControl?.current != false else { takeover(); return false }
    return lock.withLock {
      current && !takenOver && lease?.id == owner.lease && lease?.epoch == owner.epoch
        && lease?.action == owner.action && lease?.baseline == activity && lease?.closed == false
        && windowActivity?.matches(selection: lease?.selection, activity: activity) != false
    }
  }

  // A held route outlives its dispatch, never the authenticated lease.
  func holdingLease(_ owner: KeyGuardian.Owner, target: String, activity: Int) -> Bool {
    guard readActivity() == activity, desktopControl?.current != false else { return false }
    return lock.withLock {
      current && !takenOver && lease?.id == owner.lease && lease?.epoch == owner.epoch
        && lease?.closed == false && windowActivity?.isStale(target, activity: activity) != true
    }
  }

  private var live = true
  private var minimumEpoch = 0
  private var ping: ContinuousClock.Instant
  private let now: () -> ContinuousClock.Instant
  let windowActivity: WindowActivity?
  private let readActivity: () -> Int
  private var knownActions = Set<String>()
  // Connection scope. Neither a recapture nor a new lease on the same
  // connection may acknowledge a takeover. Read-only inspection remains safe.
  private var takenOver = false
  private var observed: Int?
  private var marker: ResumeMarker?
  private let markerOwner = UUID()

  func protect(_ marker: ResumeMarker) {
    lock.withLock { self.marker = marker }
  }

  // Only connections without a window monitor use the global observation count as a takeover
  // signal. Shared connections track changes independently for each target.
  func observeActivity(_ count: Int) throws {
    let arm: ResumeMarker? = try lock.withLock {
      guard current, lease?.closed == false else { throw Refusal.stale }
      if let observed {
        if windowActivity == nil && observed != count { takenOver = true }
        return nil
      }
      return marker
    }
    // File I/O stays off the cancellation lock. If close races arming, an
    // orphaned marker can only require another explicit decision.
    try arm?.arm(markerOwner)
    try lock.withLock {
      guard current, lease?.closed == false else { throw Refusal.stale }
      if observed == nil { observed = count }
    }
  }

  private func checkConflict() throws {
    switch windowActivity?.conflict {
    case .targetInput, .uncertainInput: throw UserBusy()
    case .peerWrite, .invalidated: throw Refusal.stale
    case nil: return
    }
  }

  func requireControl() throws {
    try checkDesktop()
    try checkConflict()
    guard !keys.blocked else { throw Refusal.unavailable }
    try lock.withLock {
      guard !takenOver else { throw UserBusy() }
    }
  }

  func takeover() {
    // A known window change already rejects its plans. It must not latch
    // unrelated windows into a connection-wide busy state.
    if windowActivity?.stale != true { lock.withLock { takenOver = true } }
    keys.cancel()
  }

  func acceptReview(_ original: Int, current count: Int, allowed: Bool) throws {
    try checkConflict()
    try lock.withLock {
      guard !takenOver, allowed, windowActivity != nil || observed == nil || observed == original else {
        takenOver = true
        throw UserBusy()
      }
      if observed != nil { observed = count }
    }
  }

  init(desktopControl: DesktopControl? = nil, appMode: Bool = false,
       windowActivity: WindowActivity? = nil,
       watchLauncher: @escaping () -> Process = KeyWatch.helper,
       activity: @escaping () -> Int = ActivityTracker.count,
       now: @escaping () -> ContinuousClock.Instant = { .now }) {
    held = HeldInputs(now: now)
    keys = KeyGuardian(held: held)
    self.appMode = appMode
    self.desktopControl = desktopControl
    self.watchLauncher = watchLauncher
    self.windowActivity = windowActivity
    windowActivity?.guardian = keys
    if let windowActivity { readActivity = { windowActivity.count } }
    else { readActivity = activity }
    self.now = now
    ping = now()
  }

  private var current: Bool { live && ping + .seconds(15) > now() }

  func open(_ id: String, _ epoch: Int) throws {
    try checkDesktop()
    if let desktopControl { try demand(epoch >= desktopControl.stamp.controlEpoch) }
    try lock.withLock {
      guard current else { throw Refusal.stale }
      guard lease == nil else { throw LeaseBusy() }
      guard epoch >= minimumEpoch else { throw Refusal.stale }
      lease = Lease(id: id, epoch: epoch)
    }
  }
  func heartbeat() throws {
    try checkDesktop()
    try lock.withLock {
      try demand(current)
      ping = now()
    }
  }
  func check(_ id: String, _ epoch: Int? = nil) throws {
    try checkDesktop()
    try lock.withLock {
      guard current, let s = lease, s.id == id, !s.closed, epoch == nil || s.epoch == epoch
      else { throw Refusal.controlLost }
    }
  }
  var expired: Bool { lock.withLock { !current } }

  // Sampling may involve WindowServer. Never block stop on these checks.
  func checkDispatch(_ id: String, epoch: Int, action: String, activity: Int) throws {
    try checkInput(activity)
    try checkDesktop()
    try lock.withLock {
      guard current, !takenOver, let s = lease, s.id == id, !s.closed, s.epoch == epoch,
        s.action == action, s.baseline == activity,
        windowActivity?.matches(selection: s.selection, activity: activity, verifying: true) != false
      else { throw Refusal.stale }
    }
  }
  func stop(_ id: String, epoch: Int?) throws -> Object {
    let stopped: Lease = try lock.withLock {
      guard var s = lease, s.id == id, epoch == nil || (epoch ?? 0) >= s.epoch else {
        throw Refusal.stale
      }
      s.closed = true
      s.epoch = epoch ?? s.epoch
      minimumEpoch = s.epoch
      // Unknown cleanup permanently retires this connection.
      if epoch == nil && s.action != nil { live = false }
      lease = s
      return s
    }
    if let action = stopped.action { keys.cancel(action) }
    let released = held.releaseAll()
    if epoch == nil {
      // The closed lease excludes another open until the marker is settled.
      // A cancel or revoke never waits for system counters or disk I/O.
      defer { lock.withLock { lease = nil } }
      let count = lock.withLock { live && observed != nil } ? readActivity() : nil
      let clean: ResumeMarker? = lock.withLock {
        if windowActivity == nil, let observed, observed != count { takenOver = true }
        guard current && !takenOver && observed != nil else { return nil }
        observed = nil
        return marker
      }
      if released { try clean?.clear(markerOwner) }
      held.forgetReleases()
    }
    let pending = stopped.action.map { [$0] } ?? []
    return [
      "epoch": stopped.epoch, "cleanup": pending.isEmpty && released && !keys.blocked ? "clear" : "unknown", "inFlight": pending,
    ]
  }

  // A Space switch invalidates geometry and all prepared input, not the
  // application's verified identity. Never carry an in-flight dispatch over.
  func spaceChanged() {
    windowActivity?.retireAll()
    lock.withLock {
      if windowActivity == nil || lease?.action != nil { live = false }
    }
    keys.cancel()
  }

  // Like stop, reject new work immediately. Keep the heartbeat and the
  // original lease available for authenticated release and close.
  func retireTarget() {
    lock.withLock { lease?.closed = true }
    keys.cancel()
  }

  func invalidate() {
    lock.withLock { live = false }
    keys.cancel()
  }
  var activity: Int { readActivity() }

  // Work lane only. Keep the reviewed target live through every final AX check.
  private var inputGuard: (() throws -> Void)?
  private var reviewed: Int?

  // The input guard must still authenticate the click and check for takeover.
  func reviewedKeyActivity(original: Int) -> Int? {
    guard reviewStart == original, let reviewed, reviewed == original + 1 else { return nil }
    return reviewed
  }
  private(set) var reviewStart: Int?
  func confirmLocalClick(before: Int, after: Int) throws {
    try acceptReview(before, current: after, allowed: reviewed == before && after == before + 1)
    reviewed = after
  }
  func guarding<T>(activity: Int, original: Int? = nil, _ verify: @escaping () throws -> Void, _ body: () throws -> T)
    rethrows -> T
  {
    precondition(inputGuard == nil)
    inputGuard = verify
    reviewStart = original
    reviewed = activity
    defer {
      inputGuard = nil
      reviewed = nil
      reviewStart = nil
    }
    return try body()
  }
  func checkInput(_ activity: Int) throws {
    try requireControl()
    do {
      try inputGuard?()
      guard reviewed == nil || reviewed == activity,
        lock.withLock({ windowActivity != nil || observed == nil || observed == activity }),
        readActivity() == activity
      else { throw UserBusy() }
    } catch is UserBusy {
      // Input may have arrived while the final AX guard was running.
      try checkConflict()
      takeover()
      throw UserBusy()
    }
  }
  func dispatch<T>(_ id: String, epoch: Int, action: String, activity: Int, body: () throws -> T)
    throws -> T
  {
    let selection = windowActivity?.beginDispatch()
    try checkInput(activity)
    try checkDesktop()
    try lock.withLock {
      // Recheck only the in-memory window state here. Never run the AX guard
      // or sample HID under the lock shared with cancellation.
      guard current, !takenOver, var s = lease, s.id == id, !s.closed, s.epoch == epoch,
        s.action == nil, windowActivity?.matches(selection: selection, activity: activity) != false,
        knownActions.count < 65536, knownActions.insert(action).inserted
      else { throw Refusal.stale }
      s.action = action
      s.baseline = activity
      s.selection = selection
      lease = s
    }
    defer {
      lock.withLock {
        lease?.action = nil
        lease?.baseline = nil
        lease?.selection = nil
      }
    }
    do {
      return try body()
    } catch {
      // After a possible send, USER_BUSY would incorrectly promise zero
      // delivery. Preserve the pending outcome even after catalog withdrawal.
      if error is UserBusy || error is InputYield,
        let selection, windowActivity?.attempted(selection) == true { throw Refusal.unconfirmed }
      throw error
    }
  }
}



// A random generation only. The descriptor is owned by the login lock.
// A short or malformed marker is still treated as requiring reauthorization.
final class ResumeMarker {
  let fd: Int32
  private let lock = NSLock()
  private var owners = Set<UUID>()
  private let standalone = UUID()
  // An atomic shortcut may overlap its own connection's held modifiers.
  // Only the final successful cleanup may remove byte 17.
  private var pressOwner: UUID?
  private var presses = Set<UUID>()
  private var originalSize: off_t = 0

  func beginPress(owner: UUID = UUID()) throws -> UUID {
    try lock.withLock {
      if let pressOwner {
        guard pressOwner == owner else { throw Refusal.unavailable }
      } else {
        originalSize = off_t(try snapshot().count)
        var byte: UInt8 = 1
        guard pwrite(fd, &byte, 1, 16) == 1 else { throw Refusal.unavailable }
        pressOwner = owner
      }
      let token = UUID()
      presses.insert(token)
      return token
    }
  }

  func endPress(_ token: UUID) throws {
    try lock.withLock {
      guard presses.contains(token) else { throw Refusal.unavailable }
      if presses.count == 1 {
        guard ftruncate(fd, originalSize) == 0 else { throw Refusal.unavailable }
        pressOwner = nil
      }
      presses.remove(token)
    }
  }
  init(fd: Int32) { self.fd = fd }
  // A full marker records an observation, not an explicit stop. Never
  // resume with a partial marker or an unfinished key/button release.
  static func sharedResume(_ stamp: Data, controlEpoch: Int) throws -> Bool {
    guard stamp.isEmpty || stamp.count == 16 else { throw Refusal.unavailable }
    return controlEpoch > 0
  }

  // Only the exclusive execution owner may repair an interrupted press.
  fileprivate func read() throws -> Data {
    var bytes = [UInt8](repeating: 0, count: 18)
    let size = pread(fd, &bytes, bytes.count, 0)
    guard size == 0 || size == 16 || (size == 17 && bytes[16] == 1)
    else { throw Refusal.unavailable }
    return Data(bytes.prefix(size))
  }

  func snapshot() throws -> Data {
    let stamp = try read()
    guard stamp.count <= 16 else { throw Refusal.unavailable }
    return stamp
  }
  func validate(_ pending: Data) throws {
    guard try snapshot() == pending else { throw Refusal.stale }
  }
  fileprivate func rotate() throws {
    var id = UUID().uuid
    guard pwrite(fd, &id, 16, 0) == 16 else { throw Refusal.unavailable }
  }
  func arm(_ owner: UUID? = nil) throws {
    try lock.withLock {
      try rotate()
      if pressOwner != nil { originalSize = 16 }
      owners.insert(owner ?? standalone)
    }
  }

  // A dropped owner deliberately keeps the login marker armed. Never
  // truncate the marker for an unfinished key or mouse operation.
  func clear(_ owner: UUID? = nil) throws {
    try lock.withLock {
      let token = owner ?? standalone
      if owners.contains(token) && owners.count > 1 {
        owners.remove(token)
        return
      }
      _ = try snapshot()
      guard owners.remove(token) != nil else { return }
      guard ftruncate(fd, 0) == 0 else { throw Refusal.unavailable }
    }
  }
}

// A stable login-session lock shared by all local builds and AGH_HOME values.
final class LoginLock {
  private let fd: Int32
  private let path: String
  let marker: ResumeMarker
  // Cold status is advisory. Never create, lock or repair the input file here.
  // Only input() can establish ownership and retire an interrupted press.
  static func inspectAvailability(path: String, idle: () -> Bool = { InputAdmission.recoveryReady })
    throws -> Bool
  {
    let fd = Darwin.open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
    if fd < 0 && errno == ENOENT { return true }
    guard fd >= 0 else { throw Refusal.unavailable }
    defer { Darwin.close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_nlink == 1,
      (info.st_mode & S_IFMT) == S_IFREG else { throw Refusal.unavailable }
    guard try ResumeMarker(fd: fd).read().count == 17 else { return true }
    guard idle() else { return false }
    let watch = Darwin.open(path + ".watch", O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    if watch < 0 && errno == ENOENT { return true }
    guard watch >= 0 else { throw Refusal.unavailable }
    defer { Darwin.close(watch) }
    guard fstat(watch, &info) == 0, info.st_uid == getuid(), info.st_nlink == 1,
      (info.st_mode & S_IFMT) == S_IFREG else { throw Refusal.unavailable }
    if flock(watch, LOCK_EX | LOCK_NB) == 0 { return true }
    guard errno == EWOULDBLOCK else { throw Refusal.unavailable }
    return false
  }

  static func input(path: String? = nil, idle: () -> Bool = { InputAdmission.recoveryReady })
    throws -> LoginLock
  {
    let lock = try LoginLock(path: path ?? loginPath())
    try lock.admit(idle)
    return lock
  }

  // Only a fresh owner can retire an interrupted press. The old sender
  // cannot still hold this lock. A late watcher rechecks its parent.
  private func admit(_ idle: () -> Bool) throws {
    guard current else { throw Refusal.unavailable }
    guard try marker.read().count == 17 else { return }
    let gate = try LoginLock(path: path + ".watch")
    defer { withExtendedLifetime(gate) {} }
    guard gate.current, idle(), current else { throw Refusal.unavailable }
    try DesktopControl(loginPath: path).betweenStops {
      try marker.rotate()
      guard ftruncate(fd, 16) == 0 else { throw Refusal.unavailable }
    }
  }

  static func pendingResume() throws -> Data {
    let lock = try input()
    return try withExtendedLifetime(lock) { try lock.marker.snapshot() }
  }
  static func loginPath(clipboard: Bool = false) throws -> String {
    guard let session = CGSessionCopyCurrentDictionary() as? Object,
      let id = session["kCGSSessionAuditIDKey"] as? NSNumber
    else { throw Refusal.unavailable }
    var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    let length = confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, buffer.count)
    guard length > 0, length <= buffer.count else { throw Refusal.unavailable }
    let path = URL(fileURLWithPath: String(cString: buffer)).appendingPathComponent(
      "agh-desktop-\(getuid())-\(id)\(clipboard ? "-clipboard" : "").lock")
    return path.path
  }
  convenience init(clipboard: Bool = false) throws {
    try self.init(path: Self.loginPath(clipboard: clipboard))
  }
  // A release worker may outlive its sender. Its shared lock is released
  // by the kernel on exit and never blocks another watcher or a normal press.
  static func watching(_ path: String) throws -> LoginLock {
    try LoginLock(path: path + ".watch", mode: LOCK_SH)
  }
  convenience init(path: String) throws { try self.init(path: path, mode: LOCK_EX) }
  private init(path: String, mode: Int32) throws {
    let fd = Darwin.open(path, O_CREAT | O_CLOEXEC | O_RDWR | O_NOFOLLOW, 0o600)
    var attrs = stat()
    guard fd >= 0, fstat(fd, &attrs) == 0, attrs.st_uid == getuid(), attrs.st_nlink == 1,
      (attrs.st_mode & S_IFMT) == S_IFREG, flock(fd, mode | LOCK_NB) == 0
    else {
      if fd >= 0 { Darwin.close(fd) }
      throw Refusal.unavailable
    }
    self.fd = fd
    marker = ResumeMarker(fd: fd)
    self.path = path
  }
  var current: Bool {
    var held = stat()
    var named = stat()
    return fstat(fd, &held) == 0 && held.st_nlink == 1 && lstat(path, &named) == 0
      && held.st_dev == named.st_dev && held.st_ino == named.st_ino
  }
  deinit { Darwin.close(fd) }
}

final class InputArbiter {
  private let loginLock: LoginLock
  private let fence: SessionFence
  let tracker = ActivityTracker()
  private var monitoring: String?
  func monitor(_ pid: pid_t, lease: String) {
    tracker.endReviewMonitoring()
    monitoring = lease
    tracker.beginReviewMonitoring(pid, fence: fence)
  }
  func stopMonitoring(_ lease: String) {
    guard monitoring == lease else { return }
    monitoring = nil
    tracker.endReviewMonitoring()
  }
  private let workspace = NSWorkspace.shared.notificationCenter
  private var observers = [NSObjectProtocol]()
  init(_ fence: SessionFence, holding lock: LoginLock? = nil) throws {
    self.fence = fence
    loginLock = try lock ?? LoginLock.input()
    guard loginLock.current else { throw Refusal.unavailable }
    try fence.protectKeys(loginLock.marker)
    observers.append(
      workspace.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil,
        queue: nil) { _ in fence.spaceChanged() })
    for name in [
      NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification,
      NSWorkspace.screensDidSleepNotification,
    ] {
      observers.append(
        workspace.addObserver(forName: name, object: nil, queue: nil) { _ in fence.invalidate() })
    }
  }
  func check() throws {
    guard loginLock.current && desktopAvailable() else {
      fence.invalidate()
      throw Refusal.unavailable
    }
  }
  deinit {
    let tracker = tracker
    DispatchQueue.main.async { tracker.endReviewMonitoring() }
    for observer in observers { workspace.removeObserver(observer) }
  }
}
