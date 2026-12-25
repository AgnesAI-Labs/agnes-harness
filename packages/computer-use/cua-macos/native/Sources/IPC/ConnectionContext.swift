#if DEBUG || AGH_RELEASE
  import AppKit

  /// All transferred lanes have a single owner. Shutdown wakes blocked reads
  /// immediately. FileHandles close only once their users have unwound.
  final class ConnectionContext {
    @TaskLocal static var current: ConnectionContext?
    let connectionId = ref()
    let scheduler: RequestScheduler
    let host: pid_t
    private let channels: [Int32: FileHandle]
    private let lock = NSLock()
    private var stopped = false
    private var fence: SessionFence?
    private var monitors = [DispatchSourceProtocol]()
    private var broker: DispatchSourceRead?
    private var cleanClose = false
    private var activity = ContinuousClock.now
    private var resumeUntil: ContinuousClock.Instant?
    private var mode: String?
    private var grantRevision: Int?

    // The decoder cannot grant authority. Commit only after the complete
    // selection, including signature, peer and target checks, has returned.
    func withVerifiedSelection<T>(_ select: () throws -> T) throws -> T {
      let frame = Wire.SelectionFrame()
      let result = try Wire.$selection.withValue(frame, operation: select)
      guard let bytes = frame.bytes else { throw Refusal.forbidden }
      let decision = try Wire.object(bytes)
      let signed = try decision.string("mode")
      let revision = try decision.number("grantRevision")
      try demand(revision > 0)
      try lock.withLock {
        try demand(!stopped && mode == nil && ["app", "step"].contains(signed))
        mode = signed
        grantRevision = revision
      }
      return result
    }

    var appMode: Bool { lock.withLock { mode == "app" } }

    func verifyMode(_ requested: String) throws {
      try lock.withLock { try demand(!stopped && mode == requested) }
    }

    func verifyGrant(_ revision: Int) throws {
      try lock.withLock { try demand(!stopped && grantRevision == revision) }
    }

    private let input = NSCondition()
    private var frames = [(Data, RequestScheduler.Ticket)]()
    private var ended = false

    // Keep authentication and both sequence counters on the work thread.
    // The reader only timestamps and bounds complete encrypted frames.
    func readWork(_ read: @escaping (FileHandle) throws -> Data) {
      Thread.detachNewThread { [self] in
        do {
          while true {
            let frame = try read(file(0))
            try input.withLock {
              guard !ended && frames.count < 8 else { throw LeaseBusy() }
              frames.append((frame, try scheduler.enqueue(connectionId)))
              input.signal()
            }
          }
        } catch { cancel() }
      }
    }

    func nextWork() throws -> (Data, RequestScheduler.Ticket) {
      try input.withLock {
        while frames.isEmpty && !ended { input.wait() }
        guard !ended else { throw CancellationError() }
        return frames.removeFirst()
      }
    }

    private var turn: String?

    func feedback(_ method: String, _ payload: Object) throws {
      let id = try payload.string("turn")
      try lock.withLock {
        try demand(!stopped)
        let visuals = VisualCoordinator.shared
        if method == "turn.begin" {
          turn = id
          visuals.beginTurn(connection: connectionId, turn: id)
        }
        guard turn == id else { return }
        switch method {
        case "turn.begin", "feedback.preference":
          guard let animation = payload["animation"] as? Bool else { throw Refusal.forbidden }
          visuals.setEnabled(animation)
        case "feedback.keepAlive":
          visuals.keepAlive(connection: connectionId, turn: id)
        case "turn.end":
          turn = nil
          visuals.endTurn(connection: connectionId, turn: id)
        default: throw Refusal.forbidden
        }
      }
    }

    func acquireFeedback(_ header: Object, payload: Object, fence: SessionFence) {
      lock.withLock {
        guard !stopped else { return }
        VisualCoordinator.shared.acquire(connection: connectionId, turn: turn ?? "", fence: fence,
          lease: header["leaseId"] as? String ?? "", epoch: payload["cancelEpoch"] as? Int ?? -1,
          actionID: payload["operationId"] as? String ?? header["requestId"] as? String ?? "")
      }
    }

    func cancelWork() {
      scheduler.cancel(connectionId)
      lock.withLock {
        turn = nil
        VisualCoordinator.shared.disconnect(connection: connectionId)
      }
    }

    init(channels: [Int32: Int32], host: pid_t, scheduler: RequestScheduler) {
      self.channels = channels.mapValues { FileHandle(fileDescriptor: $0, closeOnDealloc: true) }
      self.host = host
      self.scheduler = scheduler
    }

    func file(_ lane: Int32) -> FileHandle {
      // Never fall through to an inherited descriptor in the shared app.
      channels[lane] ?? FileHandle.nullDevice
    }

    func protect(_ fence: SessionFence) throws {
      try lock.withLock {
        try demand(!stopped)
        self.fence = fence
      }
    }

    func touch() throws {
      try lock.withLock {
        try demand(!stopped)
        activity = .now
      }
    }

    var expired: Bool { expired(at: .now) }

    func expired(at now: ContinuousClock.Instant) -> Bool {
      lock.withLock { stopped || (resumeUntil ?? (activity + .seconds(120))) <= now }
    }

    // No lease or action exists during pairing. Only suspend the idle limit
    // while reading this one decision. Cancellation still shuts down fd 6.
    func withResumeWait<T>(until end: ContinuousClock.Instant, _ read: () throws -> T) throws -> T {
      try lock.withLock {
        try demand(!stopped && mode == nil && fence == nil && resumeUntil == nil
          && activity + .seconds(120) > .now && end > .now)
        resumeUntil = end
      }
      defer { lock.withLock { resumeUntil = nil } }
      try file(5).write(contentsOf: Data([2]))
      let value = try read()
      try lock.withLock {
        try demand(!stopped && .now < end)
        activity = .now
      }
      return value
    }

    // This enables the paste capability only. Host still approves every paste.
    func allowsLaunchedClipboard(_ installation: DesktopOffer.App, app: String, selected: String?) -> Bool {
      lock.withLock { !stopped && grantRevision != nil && installation.strong && app == selected }
    }

    func receiveTimeout(_ lane: Int32, seconds: Int) throws {
      var timeout = timeval(tv_sec: seconds, tv_usec: 0)
      try demand(setsockopt(file(lane).fileDescriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout,
        socklen_t(MemoryLayout<timeval>.size)) == 0)
    }

    func watchBroker(_ fd: Int32) throws {
      // Node's stdio pipes are Unix stream sockets. A broken Host must
      // interrupt only these lanes, never deliver SIGPIPE to the whole app.
      var one: Int32 = 1
      var timeout = timeval(tv_sec: 3, tv_usec: 0)
      for channel in channels.values {
        try demand(setsockopt(channel.fileDescriptor, SOL_SOCKET, SO_NOSIGPIPE, &one, 4) == 0)
        try demand(setsockopt(channel.fileDescriptor, SOL_SOCKET, SO_SNDTIMEO, &timeout,
          socklen_t(MemoryLayout<timeval>.size)) == 0)
      }
      let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .global(qos: .userInteractive))
      source.setEventHandler { [weak self] in self?.cancel() }
      source.setCancelHandler { Darwin.close(fd) }
      broker = source
      source.resume()
    }

    func opened() { lock.withLock { cleanClose = false } }

    func closed(_ receipt: Object) {
      lock.withLock {
        cleanClose = receipt["cleanup"] as? String == "clear"
          && (receipt["inFlight"] as? [String])?.isEmpty == true
      }
    }

    // Broker exit follows work and control teardown. A bare EOF or a lost
    // release must not be interpreted as an acknowledged close.
    func finish() {
      cancel()
      guard let broker else { return }
      let fd = Int32(broker.handle)
      let success = lock.withLock { cleanClose && fence?.keys.blocked == false }
      if success {
        var byte: UInt8 = 1
        _ = Darwin.write(fd, &byte, 1)
      }
      broker.cancel()
    }

    private func watch(_ source: DispatchSourceProtocol) {
      lock.withLock {
        monitors.append(source)
        source.resume()
        if stopped { source.cancel() }
      }
    }

    func watchDesktop(_ pid: pid_t) throws {
      try demand(pid > 1)
      let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit,
        queue: .global(qos: .userInteractive))
      source.setEventHandler { [weak self] in self?.cancel() }
      watch(source)
      try demand(kill(pid, 0) == 0)
    }

    // Only a confirmed process exit retires the target. Preserve the control
    // lane so the owner can close the lease and verify its cleanup receipt.
    func watchTarget(_ pid: pid_t, launched: UInt64) throws {
      try demand(pid > 1 && ProcessRef.started(pid) == launched)
      let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit,
        queue: .global(qos: .userInteractive))
      source.setEventHandler { [weak self] in self?.targetExited() }
      // Registration is asynchronous. A reused PID or a vanished process can
      // predate the kernel watch. An inconclusive query is not an exit.
      source.setRegistrationHandler { [weak self] in
        if let start = ProcessRef.started(pid) {
          if start != launched { self?.targetExited() }
        } else if kill(pid, 0) != 0 && errno == ESRCH {
          self?.targetExited()
        }
      }
      watch(source)
    }

    private func targetExited() {
      let owner = lock.withLock { stopped ? nil : fence }
      owner?.retireTarget()
      if let signal = channels[5] { shutdown(signal.fileDescriptor, SHUT_WR) }
    }

    func cancel() {
      let state: (SessionFence?, [DispatchSourceProtocol])? = lock.withLock {
        guard !stopped else { return nil }
        stopped = true
        return (fence, monitors)
      }
      guard let (owner, sources) = state else { return }
      owner?.invalidate()
      input.withLock {
        ended = true
        frames.removeAll()
        input.broadcast()
      }
      cancelWork()
      for source in sources { source.cancel() }
      // Bootstrap closes early. Keep the binding signal until the connection unwinds.
      for lane: Int32 in [0, 1, 3, 6] {
        if let channel = channels[lane] { shutdown(channel.fileDescriptor, SHUT_RDWR) }
      }
      owner?.keys.drain()
    }
  }

  extension LocalPairing {
    // Shared execution already owns the login lock and the AppKit run loop.
    // Keep approval on this connection's worker, outside the execution slot.
    static func startShared(_ context: ConnectionContext, reservation: LoginLock) throws {
      try demand(Bundle.main.bundleIdentifier == InstalledApp.identifier && context.host > 1
        && desktopAvailable() && Permissions.accessibilityGranted)
      try context.receiveTimeout(4, seconds: 3)
      let bootstrap = try DiagnosticSession.readBootstrap(context.file(4), shared: true)
      let control = try bootstrap.bindControl()
      let pairingWatch = control.watch { context.cancel() }
      defer { pairingWatch.cancel() }
      let stamp = try reservation.marker.snapshot()
      func validate() throws {
        try demand(!context.expired && control.current && reservation.current
          && desktopAvailable() && Permissions.accessibilityGranted)
        try reservation.marker.validate(stamp)
      }
      var peer: pid_t?
      var selectedAppRef: String?
      let selection = try context.withVerifiedSelection {
        let target = try DesktopApproval.select(
          resume: try ResumeMarker.sharedResume(stamp, controlEpoch: control.stamp.controlEpoch),
          approvalExpiresAt: bootstrap.approvalExpiresAt,
          selectedRef: { selectedAppRef = $0 }, verified: { peer = $0 }, checkSession: validate)
        try demand(peer != nil && selectedAppRef != nil)
        return target
      }
      guard let peer, let selectedAppRef else { throw Refusal.forbidden }
      try context.watchDesktop(peer)
      let target: NSRunningApplication?
      let pending: DesktopLaunch?
      let clipboard: Bool
      switch selection {
      case .running(let process, let allowed, let launch):
        target = try process.validate()
        pending = launch
        clipboard = allowed
      case .installed(let launch):
        target = nil
        pending = launch
        clipboard = context.allowsLaunchedClipboard(launch.installation.app,
          app: launch.app, selected: selectedAppRef)
      }
      try validate()
      pairingWatch.cancel()
      try context.receiveTimeout(0, seconds: 3)
      let ready = context.file(5)
      try ready.write(contentsOf: Data([1]))
      // Keep lane 5 open as a one-way binding lifetime signal.
      try DiagnosticSession.serve(reservation: reservation, desktopPID: peer, target: target,
        bootstrap: bootstrap, model: true, authorizedDesktop: true, pending: pending,
        clipboard: clipboard, context: context, selectedAppRef: selectedAppRef)
    }
  }
#endif
