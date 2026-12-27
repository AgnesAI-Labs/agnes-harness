#if DEBUG || AGH_RELEASE
  import Foundation

  // One request per private socket. The runtime identifies a build, not a principal.
  // Authenticate the kernel peer separately before reading any bytes.
  struct LocalHandshake {
    enum Failure: Error { case timeout, version }
    struct Message: Codable, Equatable {
      let kind: String
      let version: Int
      let runtime: String
      let connection: UUID
      let command: String
      var permissions: [String: Bool]?
    }

    static func checkUser(_ uid: uid_t, current: uid_t = getuid(), effective: uid_t = geteuid()) throws {
      try demand(uid != 0 && uid == current && uid == effective)
    }

    private let socket: Int32
    private let runtime: String
    private let command: String
    private let deadline: ContinuousClock.Instant

    init(_ socket: Int32, runtime: String, command: String, timeout: Duration = .seconds(2)) throws {
      self.socket = socket
      self.runtime = runtime
      self.command = command
      deadline = .now + timeout
      var one: Int32 = 1
      var limit = timeval(tv_sec: 2, tv_usec: 0)
      try demand(setsockopt(socket, SOL_SOCKET, SO_NOSIGPIPE, &one, 4) == 0)
      for option in [SO_RCVTIMEO, SO_SNDTIMEO] {
        try demand(setsockopt(socket, SOL_SOCKET, option, &limit, socklen_t(MemoryLayout<timeval>.size)) == 0)
      }
    }

    private func send(_ kind: String, _ id: UUID, permissions: [String: Bool]? = nil) throws {
      let body = try JSONEncoder().encode(Message(kind: kind, version: 1, runtime: runtime,
        connection: id, command: command, permissions: permissions))
      try demand(body.count <= 1024)
      let frame = withUnsafeBytes(of: UInt16(body.count).bigEndian) { Data($0) } + body
      try demand(frame.withUnsafeBytes { Darwin.write(socket, $0.baseAddress, $0.count) } == frame.count)
    }

    private func read(_ count: Int) throws -> Data {
      var result = Data()
      while result.count < count {
        let remaining = ContinuousClock.now.duration(to: deadline).components
        let millis = remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000
        var event = pollfd(fd: socket, events: Int16(POLLIN), revents: 0)
        guard millis > 0, poll(&event, 1, Int32(millis)) == 1 else { throw Failure.timeout }
        var bytes = [UInt8](repeating: 0, count: count - result.count)
        let n = Darwin.read(socket, &bytes, bytes.count)
        try demand(n > 0)
        result.append(contentsOf: bytes.prefix(n))
      }
      return result
    }

    func expect(_ kind: String, _ id: UUID?, allowInspection: Bool = false) throws -> Message {
      let size = try read(2).reduce(0) { $0 * 256 + Int($1) }
      try demand((1...1024).contains(size))
      let value = try JSONDecoder().decode(Message.self, from: read(size))
      guard value.version == 1, value.runtime == runtime else { throw Failure.version }
      try demand(value.kind == kind || (allowInspection && kind == "query" && value.kind == "inspect"))
      try demand(value.command == command && (id == nil || id == value.connection))
      try demand((kind == "permissions") == (value.permissions != nil))
      return value
    }

    func query(inspectOnly: Bool = false) throws -> [String: Bool] {
      let id = UUID()
      try send("hello", id)
      _ = try expect("ready", id)
      try send(inspectOnly ? "inspect" : "query", id)
      let result = try expect("permissions", id)
      var expected: Set<String> = ["accessibility", "screen", "locked", "inputMonitoring"]
      if inspectOnly { expected.insert("inputIsolated") }
      guard let status = result.permissions, Set(status.keys) == expected
      else { throw Refusal.forbidden }
      return status
    }

    func respond(_ inspect: () -> [String: Bool]) throws {
      _ = try respondToShared(inspect: inspect, isolated: nil)
    }

    // Only the shared listener accepts a status-only query. A probe ends
    // here, before descriptor transfer or creation of a ConnectionContext.
    func respondToShared(inspect: () -> [String: Bool], isolated: (() throws -> Bool)?) throws -> Bool {
      let id = try expect("hello", nil).connection
      try send("ready", id)
      let request = try expect("query", id, allowInspection: isolated != nil)
      var status = inspect()
      if request.kind == "inspect" {
        status["inputIsolated"] = try isolated?()
      } else if try isolated?() == true {
        throw Refusal.unavailable
      }
      try send("permissions", id, permissions: status)
      return request.kind == "query"
    }
  }
#endif
