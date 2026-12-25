#if DEBUG || AGH_RELEASE
  import AppKit
  import Security
  import Transfer

  // The child of the Host only authenticates and transfers descriptors. Launch
  // Services owns the execution app. Only diagnostics use single-shot instances.
  public enum IndependentLaunch {
    static func lanes(_ verb: String) throws -> [Int32] {
      switch verb {
      case "--capability-status": return []
      case "--desktop-session": return [0, 1, 3, 4, 5, 6]
      #if DEBUG && !AGH_RELEASE
        case "--app-pair": return [0, 1]
        case "--model-session", "--pair-session": return [0, 1, 3, 4, 5]
        case "--sample-session", "--diagnostic-ipc": return [0, 1, 3, 4]
      #endif
      default: throw Refusal.forbidden
      }
    }

    private static func socket(_ path: String, listen: Bool) throws -> Int32 {
      try demand(path.range(of: #"\A/tmp/agh-cu-[a-zA-Z0-9]{6}/peer\z"#, options: .regularExpression) != nil)
      let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
      try demand(fd >= 0 && fcntl(fd, F_SETFD, FD_CLOEXEC) == 0)
      var address = sockaddr_un()
      address.sun_family = sa_family_t(AF_UNIX)
      address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
      withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
      let result = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
          let size = socklen_t(MemoryLayout<sockaddr_un>.size)
          return listen ? Darwin.bind(fd, $0, size) : Darwin.connect(fd, $0, size)
        }
      }
      try demand(result == 0)
      return fd
    }

    // Neither knowing the socket path nor running as the same user is sufficient.
    // Bind both live tasks to the strict on-disk code requirement and CDHash.
    static func authenticate(_ fd: Int32, audit: UInt32? = nil) throws -> pid_t {
      var uid: uid_t = 0
      var gid: gid_t = 0
      var token = audit_token_t()
      var length = socklen_t(MemoryLayout<audit_token_t>.size)
      try demand(getpeereid(fd, &uid, &gid) == 0)
      try LocalHandshake.checkUser(uid)
      try demand(getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) == 0
        && length == MemoryLayout<audit_token_t>.size)
      if let audit { try demand(token.val.6 == audit) }
      let pid = pid_t(bitPattern: token.val.5)
      var buffer = [CChar](repeating: 0, count: 4096)
      try demand(pid > 1 && proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0
        && String(cString: buffer) == Bundle.main.executableURL?.path)
      let attributes = [kSecGuestAttributeAudit as String: withUnsafeBytes(of: token) { Data($0) }]
      var code: SecCode?
      guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &code) == errSecSuccess,
        let code, InstalledApp.validSignature(app: Bundle.main.bundleURL, peer: code)
      else { throw Refusal.forbidden }
      return pid
    }

    final class LaunchResult {
      let lock = NSLock()
      var pid: pid_t?
      func open(_ arguments: [String], deadline: ContinuousClock.Instant = .now + .seconds(4)) throws -> pid_t {
        let app = Bundle.main.bundleURL
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.promptsUserIfNeeded = false
        config.addsToRecentItems = false
        config.createsNewApplicationInstance = true
        config.arguments = arguments
        NSWorkspace.shared.openApplication(at: app, configuration: config) { process, error in
          self.lock.withLock {
            self.pid = error == nil && process?.bundleURL?.path == app.path
              ? process?.processIdentifier ?? -1 : -1
          }
        }
        while ContinuousClock.now < deadline {
          if let result = lock.withLock({ pid }) {
            try demand(result > 1)
            return result
          }
          RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.01))
        }
        throw LocalHandshake.Failure.timeout
      }
    }

    static func runtime() throws -> String {
      guard let executable = Bundle.main.executableURL else { throw Refusal.forbidden }
      return sha(try Data(contentsOf: executable))
    }

    private static func handoff(_ verb: String, _ files: [Int32], _ digest: String) throws -> Int32 {
      var template = Array("/tmp/agh-cu-XXXXXX".utf8CString)
      guard mkdtemp(&template) != nil else { throw Refusal.unavailable }
      let root = String(cString: template)
      let path = root + "/peer"
      defer { unlink(path); rmdir(root) }
      let server = try socket(path, listen: true)
      defer { close(server) }
      try demand(listen(server, 1) == 0)
      let pid = try LaunchResult().open(["--independent", path, verb])
      var request = pollfd(fd: server, events: Int16(POLLIN), revents: 0)
      guard poll(&request, 1, 1500) == 1, request.revents == POLLIN else { throw LocalHandshake.Failure.timeout }
      let client = accept(server, nil, nil)
      try demand(client >= 0)
      try demand(try authenticate(client) == pid)
      let status = try LocalHandshake(client, runtime: digest, command: verb).query()
      if files.isEmpty {
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(status))
        return client
      }
      if verb != "--diagnostic-ipc" {
        try demand(status["accessibility"] == true && status["screen"] == true && status["locked"] == false)
      }
      try demand(getppid() > 1 && agh_send_lanes(client, files, Int32(files.count)))
      return client
    }

    public static func launch(_ verb: String, digest: String) throws {
      do { try start(verb, digest: digest) }
      catch LocalHandshake.Failure.timeout { exit(75) }
      catch LocalHandshake.Failure.version { exit(78) }
    }

    private static func start(_ verb: String, digest: String) throws {
      guard try runtime() == digest else { throw LocalHandshake.Failure.version }
      let files = try lanes(verb)
      let parent = getppid()
      try demand(parent > 1 && files.allSatisfy { fcntl($0, F_GETFD) >= 0 })
      if verb == "--capability-status", var status = try SharedEndpoint.current(digest).inspect() {
        // Keep the four-field capability response. The guide check reports isolation.
        status.removeValue(forKey: "inputIsolated")
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(status))
        return
      }
      let client = try verb == "--desktop-session"
        ? SharedEndpoint.current(digest).connect(files)
        : handoff(verb, files, digest)
      defer { close(client) }
      if files.isEmpty { return }
      for fd in files { close(fd) }
      // Keep no copies of the lanes. Host EOF must reach the worker directly.
      var watch = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
      while getppid() == parent {
        let result = poll(&watch, 1, 250)
        if result > 0 {
          var success: UInt8 = 0
          try demand(read(client, &success, 1) == 1 && success == 1)
          return
        }
        if result < 0 && errno != EINTR { throw Refusal.unavailable }
      }
      throw Refusal.unavailable
    }

    private static var channels: [Int32: Int32] = [:]
    private static var broker: pid_t?
    private static var monitor: DispatchSourceRead?
    private static let lock = NSLock()
    private static var active: SessionFence?

    // EOF alone is not evidence of a successful command.
    public static func complete() {
      guard let monitor else { return }
      var success: UInt8 = 1
      _ = write(Int32(monitor.handle), &success, 1)
    }

    static func protect(_ fence: SessionFence) {
      if broker != nil { lock.withLock { active = fence } }
    }

    static var host: pid_t {
      if let context = ConnectionContext.current { return context.host }
      guard let broker else { return getppid() }
      return parent(of: broker)
    }

    static func parent(of broker: pid_t) -> pid_t {
      var info = proc_bsdinfo()
      let size = Int32(MemoryLayout.size(ofValue: info))
      guard proc_pidinfo(broker, PROC_PIDTBSDINFO, 0, &info, size) == size,
        info.pbi_uid == getuid(), info.pbi_ppid > 1 else { return -1 }
      return pid_t(bitPattern: info.pbi_ppid)
    }

    public static func file(_ lane: Int32, closeOnDealloc: Bool = false) -> FileHandle {
      if let context = ConnectionContext.current {
        let handle = context.file(lane)
        guard closeOnDealloc else { return handle }
        // A single-use launch intent may close its handle. Keep the owned
        // socket available to interrupt it on cancellation and broker loss.
        let fd = fcntl(handle.fileDescriptor, F_DUPFD_CLOEXEC, 0)
        return fd >= 0 ? FileHandle(fileDescriptor: fd, closeOnDealloc: true) : .nullDevice
      }
      if let fd = channels[lane] { return FileHandle(fileDescriptor: fd, closeOnDealloc: closeOnDealloc) }
      // Only the raw debug diagnostic harness uses inherited descriptors.
      guard broker == nil else { _exit(77) }
      return FileHandle(fileDescriptor: lane, closeOnDealloc: closeOnDealloc)
    }

    public static func receive(path: String, verb: String) throws {
      let files = try lanes(verb)
      try demand(verb != "--desktop-session")
      // Check in with Launch Services before waiting for the broker. Waiting
      // first can deadlock openApplication's completion callback.
      _ = NSApplication.shared
      try demand(getppid() == 1)
      let fd = try socket(path, listen: false)
      broker = try authenticate(fd)
      try LocalHandshake(fd, runtime: runtime(), command: verb).respond(Permissions.capabilityStatus)
      if files.isEmpty { exit(0) }
      var received = [Int32](repeating: -1, count: files.count)
      try demand(agh_receive_lanes(fd, &received, Int32(files.count)) && host > 1)
      channels = Dictionary(uniqueKeysWithValues: zip(files, received))
      let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .global(qos: .userInteractive))
      source.setEventHandler {
        let fence = lock.withLock { active }
        fence?.invalidate()
        fence?.keys.drain()
        _exit(77)
      }
      monitor = source
      source.resume()
    }
  }
#endif
