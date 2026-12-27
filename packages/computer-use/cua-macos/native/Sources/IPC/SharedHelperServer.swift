#if DEBUG || AGH_RELEASE
  import AppKit
  import Transfer

  public final class SharedHelperServer {
    let scheduler = RequestScheduler()
    private let lock = NSLock()
    private var connections = [String: ConnectionContext]()
    private var accepting = false
    private var retiring = false
    private var served = false
    var stopping: Bool { lock.withLock { retiring } }

    func accept(_ context: ConnectionContext) throws {
      try lock.withLock {
        try demand(!retiring && !scheduler.unsafe && connections[context.connectionId] == nil)
        connections[context.connectionId] = context
        served = true
      }
    }

    func close(_ id: String) {
      let context = lock.withLock { connections[id] }
      context?.finish()
      lock.withLock {
        connections[id] = nil
        if served && connections.isEmpty && !accepting { retiring = true }
      }
    }

    private func isolate() {
      let all = lock.withLock {
        retiring = true
        return Array(connections.values)
      }
      for context in all { context.cancel() }
    }

    public static func run() throws -> Never {
      // This process serves authenticated connections until its explicit shutdown path runs.
      // AppKit automatic termination would otherwise reclaim it after any temporary panel closes.
      ProcessInfo.processInfo.disableAutomaticTermination("Serves authenticated desktop sessions")
      let app = NSApplication.shared
      try demand(getppid() == 1 && Bundle.main.bundleIdentifier == InstalledApp.identifier)
      app.setActivationPolicy(.accessory)
      let endpoint = try SharedEndpoint.current(IndependentLaunch.runtime())
      let reservation = try LoginLock.input()
      let listener = try endpoint.socket(listening: true)
      let ready = try endpoint.publish()
      let server = SharedHelperServer()
      DispatchQueue.global(qos: .userInitiated).async {
        server.listen(listener, endpoint: endpoint, ready: ready, reservation: reservation)
        Darwin.close(listener)
        endpoint.retire(ready, holding: reservation)
        exit(0)
      }
      app.run()
      server.isolate()
      exit(77)
    }

    // A retiring or replaced owner cannot attest to isolation. Only the
    // scheduler's cleanup fence can, irrespective of active or queued work.
    func inputIsolated(_ reservation: LoginLock) throws -> Bool {
      guard !stopping && reservation.current else { throw Refusal.unavailable }
      return scheduler.unsafe
    }

    private func listen(_ listener: Int32, endpoint: SharedEndpoint,
      ready: SharedEndpoint.Ready, reservation: LoginLock)
    {
      let startup = ContinuousClock.now + .seconds(10)
      while !stopping {
        if scheduler.unsafe { isolate(); return }
        if .now >= startup && lock.withLock({ !served }) { return }
        var event = pollfd(fd: listener, events: Int16(POLLIN), revents: 0)
        let result = poll(&event, 1, 50)
        if result == 0 || (result < 0 && errno == EINTR) { continue }
        guard result > 0 && event.revents == POLLIN else { isolate(); return }
        guard lock.withLock({ accepting = !retiring; return accepting }) else { return }
        defer {
          lock.withLock {
            accepting = false
            if served && connections.isEmpty { retiring = true }
          }
        }
        let fd = Darwin.accept(listener, nil, nil)
        guard fd >= 0 else { continue }
        do {
          try demand(fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 && reservation.current)
          let broker = try IndependentLaunch.authenticate(fd, audit: endpoint.audit)
          let host = IndependentLaunch.parent(of: broker)
          try demand(host > 1)
          let handshake = try LocalHandshake(fd, runtime: ready.binding,
            command: "--desktop-session", timeout: .seconds(3))
          let admit = try handshake.respondToShared(inspect: Permissions.capabilityStatus,
            isolated: { [self] in try inputIsolated(reservation) })
          if !admit {
            Darwin.close(fd)
            continue
          }
          let files = try IndependentLaunch.lanes("--desktop-session")
          var received = [Int32](repeating: -1, count: files.count)
          try demand(agh_receive_lanes(fd, &received, Int32(files.count)))
          let context = ConnectionContext(channels: Dictionary(uniqueKeysWithValues: zip(files, received)),
            host: host, scheduler: scheduler)
          try demand(reservation.current && IndependentLaunch.parent(of: broker) == host)
          try accept(context)
          do { try context.watchBroker(fd) }
          catch {
            close(context.connectionId)
            throw error
          }
          Thread.detachNewThread { [self] in
            defer { close(context.connectionId) }
            do {
              try ConnectionContext.$current.withValue(context) {
                try LocalPairing.startShared(context, reservation: reservation)
              }
            } catch { context.cancel() }
          }
        } catch { Darwin.close(fd) }
      }
    }
  }
#endif
