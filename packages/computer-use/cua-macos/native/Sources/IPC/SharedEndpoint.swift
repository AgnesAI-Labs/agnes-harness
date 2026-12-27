#if DEBUG || AGH_RELEASE
  import AppKit
  import Transfer

  /// Both sides derive the path locally. Neither a ready file nor a PID
  /// authorizes descriptor transfer. Authenticate the connected task too.
  struct SharedEndpoint {
    struct Ready: Codable, Equatable {
      let sharedVersion: Int
      let key: String
      let pid: pid_t
      let start: String
      let instanceId: UUID
      var binding: String { "\(key):\(sharedVersion):\(instanceId)" }
    }

    let audit: UInt32
    let key: String
    let directory: String
    var socketPath: String { directory + "/s" }
    var readyPath: String { directory + "/ready" }

    static func current(_ digest: String) throws -> Self {
      guard let session = CGSessionCopyCurrentDictionary() as? Object,
        let id = session["kCGSSessionAuditIDKey"] as? NSNumber else { throw Refusal.unavailable }
      let root = URL(fileURLWithPath: try LoginLock.loginPath()).deletingLastPathComponent().path
      return try Self(root: root, audit: id.uint32Value, digest: digest)
    }

    init(root: String, audit: UInt32, digest: String) throws {
      self.audit = audit
      key = "\(getuid()):\(audit):\(InstalledApp.identifier):\(digest):1"
      directory = root + "/cu-" + sha(Data(key.utf8)).prefix(24)
      try demand(socketPath.utf8.count < MemoryLayout.size(ofValue: sockaddr_un().sun_path))
      if mkdir(directory, 0o700) != 0 { try demand(errno == EEXIST) }
      try demand(try valid(directory, type: S_IFDIR, mode: 0o700))
    }

    private func valid(_ path: String, type: mode_t, mode: mode_t = 0o600) throws -> Bool {
      var st = stat()
      if lstat(path, &st) != 0 {
        try demand(errno == ENOENT)
        return false
      }
      try demand(st.st_uid == getuid() && st.st_mode == type | mode
        && (type == S_IFDIR || st.st_nlink == 1))
      return true
    }

    private func start(_ pid: pid_t) throws -> String? {
      try demand(pid > 1)
      var info = proc_bsdinfo()
      let size = Int32(MemoryLayout.size(ofValue: info))
      if proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) != size {
        try demand(kill(pid, 0) != 0 && errno == ESRCH)
        return nil
      }
      try demand(info.pbi_uid == getuid())
      return "\(info.pbi_start_tvsec).\(info.pbi_start_tvusec)"
    }

    func readReady() throws -> Ready? {
      guard try valid(readyPath, type: S_IFREG) else { return nil }
      let fd = open(readyPath, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
      try demand(fd >= 0)
      defer { close(fd) }
      var bytes = [UInt8](repeating: 0, count: 1025)
      let count = read(fd, &bytes, bytes.count)
      try demand((1...1024).contains(count))
      let data = Data(bytes.prefix(count))
      _ = try Wire.object(data)
      let value = try JSONDecoder().decode(Ready.self, from: data)
      guard value.key == key && value.sharedVersion == 1 else { throw LocalHandshake.Failure.version }
      guard let actual = try start(value.pid) else { return nil }
      try demand(actual == value.start)
      return value
    }

    func publish() throws -> Ready {
      guard let stamp = try start(getpid()) else { throw Refusal.unavailable }
      let ready = Ready(sharedVersion: 1, key: key, pid: getpid(), start: stamp, instanceId: UUID())
      let path = directory + "/" + ready.instanceId.uuidString
      let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
      try demand(fd >= 0)
      defer { close(fd); unlink(path) }
      try FileHandle(fileDescriptor: fd).write(contentsOf: JSONEncoder().encode(ready))
      try demand(rename(path, readyPath) == 0)
      return ready
    }

    // The listener is closed. Keep the login lock through removal and leave
    // a replacement generation's publication untouched.
    func retire(_ ready: Ready, holding lock: LoginLock) {
      defer { withExtendedLifetime(lock) {} }
      guard lock.current, ready.pid == getpid(), (try? readReady()) == ready else { return }
      if unlink(readyPath) == 0 { unlink(socketPath) }
    }

    func socket(listening: Bool, nonblocking: Bool = false) throws -> Int32 {
      let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
      try demand(fd >= 0)
      do {
        try demand(fcntl(fd, F_SETFD, FD_CLOEXEC) == 0)
        if nonblocking { try demand(fcntl(fd, F_SETFL, O_NONBLOCK) == 0) }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: socketPath.utf8) }
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        let rc = withUnsafePointer(to: &address) {
          $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            listening ? Darwin.bind(fd, $0, size) : Darwin.connect(fd, $0, size)
          }
        }
        if !listening && rc != 0 && (errno == ENOENT || errno == ECONNREFUSED) { throw Stopping() }
        try demand(rc == 0)
        if listening { try demand(chmod(socketPath, 0o600) == 0 && listen(fd, 16) == 0) }
        return fd
      } catch { close(fd); throw error }
    }

    private struct Stopping: Error {}

    // readReady only returns nil for missing metadata or a confirmed dead PID.
    // A socket can outlive its publisher. Never send data to an unknown listener
    // or treat a busy or unverified peer as permission to start a replacement.
    private func requireNoListener() throws {
      guard try valid(socketPath, type: S_IFSOCK) else { return }
      do {
        let fd = try socket(listening: false, nonblocking: true)
        close(fd)
        throw Refusal.unavailable
      } catch is Stopping { return }
    }

    func withStartupLock<T>(until limit: ContinuousClock.Instant, _ body: () throws -> T) throws -> T {
      let path = directory + "/start"
      let fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0o600)
      try demand(fd >= 0)
      defer { close(fd) }
      try demand(try valid(path, type: S_IFREG))
      while flock(fd, LOCK_EX | LOCK_NB) != 0 {
        try demand(errno == EWOULDBLOCK)
        if .now >= limit { throw LocalHandshake.Failure.timeout }
        usleep(10_000)
      }
      var held = stat()
      var named = stat()
      try demand(fstat(fd, &held) == 0 && held.st_nlink == 1 && lstat(path, &named) == 0
        && held.st_dev == named.st_dev && held.st_ino == named.st_ino)
      guard .now < limit else { throw LocalHandshake.Failure.timeout }
      return try body()
    }

    // Serialize with start-up, never start or take over an execution process.
    // A published but unverifiable endpoint must not become a cold probe.
    func inspect() throws -> [String: Bool]? {
      let limit = ContinuousClock.now + .seconds(3)
      return try withStartupLock(until: limit) {
        guard let ready = try readReady() else {
          try requireNoListener()
          return nil
        }
        try demand(try valid(socketPath, type: S_IFSOCK))
        let fd = try socket(listening: false)
        defer { close(fd) }
        try demand(try IndependentLaunch.authenticate(fd, audit: audit) == ready.pid)
        let handshake = try LocalHandshake(fd, runtime: ready.binding, command: "--desktop-session",
          timeout: ContinuousClock.now.duration(to: limit))
        let status = try handshake.query(inspectOnly: true)
        try demand(try readReady() == ready)
        return status
      }
    }

    func connect(_ files: [Int32]) throws -> Int32 {
      let limit = ContinuousClock.now + .seconds(10)
      return try withStartupLock(until: limit) { try handoff(files, limit: limit) }
    }

    private func handoff(_ files: [Int32], limit: ContinuousClock.Instant) throws -> Int32 {
      for attempt in 0...1 {
        do {
          let ready = try findOrStart(limit)
          guard try valid(socketPath, type: S_IFSOCK) else { throw Stopping() }
          let socket = try socket(listening: false)
          do {
            try demand(try IndependentLaunch.authenticate(socket, audit: audit) == ready.pid)
            let remaining = ContinuousClock.now.duration(to: limit)
            guard remaining > .zero else { throw LocalHandshake.Failure.timeout }
            let handshake = try LocalHandshake(socket, runtime: ready.binding,
              command: "--desktop-session", timeout: min(remaining, .seconds(3)))
            let status = try handshake.query()
            try demand(status["accessibility"] == true && status["locked"] == false)
            try demand(try readReady() == ready)
          } catch {
            close(socket)
            // A last-client shutdown may have won after connect but before
            // the signed peer handshake. Never retry against the same instance.
            if attempt == 0, try readReady() == nil {
              throw Stopping()
            }
            throw error
          }
          // Once transfer starts, even a failed send cannot be replayed.
          guard getppid() > 1 && agh_send_lanes(socket, files, Int32(files.count)) else {
            close(socket)
            throw Refusal.unavailable
          }
          return socket
        } catch is Stopping where attempt == 0 {
          // Only establishment can be retried, never a transferred request.
          usleep(50_000)
        }
      }
      throw Refusal.unavailable
    }

    private func findOrStart(_ limit: ContinuousClock.Instant) throws -> Ready {
      if let ready = try readReady() { return ready }
      // Under the startup lock, require proof that no executable owns the
      // login desktop before removing remnants or starting a new version.
      do {
        // A retiring instance removes ready before releasing the login
        // lock. Allow a short drain, without disturbing a different build.
        let drain = min(limit, .now + .milliseconds(150))
        var owner = try? LoginLock()
        while owner == nil && .now < drain {
          usleep(10_000)
          owner = try? LoginLock()
        }
        guard let lock = owner else { throw LocalHandshake.Failure.version }
        defer { withExtendedLifetime(lock) {} }
        try demand(lock.current && (try readReady()) == nil)
        try requireNoListener()
        if try valid(socketPath, type: S_IFSOCK) { try demand(unlink(socketPath) == 0) }
        if try valid(readyPath, type: S_IFREG) { try demand(unlink(readyPath) == 0) }
      }
      let pid = try IndependentLaunch.LaunchResult().open(["--serve-shared"], deadline: limit)
      while .now < limit {
        if let ready = try readReady() {
          try demand(ready.pid == pid)
          return ready
        }
        try demand(kill(pid, 0) == 0)
        usleep(10_000)
      }
      throw LocalHandshake.Failure.timeout
    }
  }
#endif
