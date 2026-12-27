import AppKit
import Security

// One anonymous, half-closable channel per action. No listener, named
// endpoint, key-down command, or access to the login marker in the child.
final class WatchLink {
  let fd: Int32
  init(_ fd: Int32) throws {
    self.fd = fd
    var on: Int32 = 1
    guard
      setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout.size(ofValue: on))) == 0
    else { throw Refusal.unavailable }
  }
  deinit { Darwin.close(fd) }

  func send(_ data: Data) -> Bool {
    data.withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, MSG_DONTWAIT) == $0.count }
  }

  // Only this link can certify a refusal before the OS posting boundary.
  struct NotPosted: Error { fileprivate init() {} }

  func beginPost() throws {
    guard send(Data([1])) else { throw NotPosted() }
  }

  enum ReadResult { case timeout, bytes(Data), failed }

  func read(_ timeout: Int32, limit: Int = 1) -> Data? {
    switch receive(timeout, limit: limit) {
    case .timeout: return nil
    case .bytes(let data): return data
    case .failed: return Data()
    }
  }

  func receive(_ timeout: Int32, limit: Int) -> ReadResult {
    // Only a successful zero-byte receive is an orderly half-close.
    // A signal must not end a hold or consume the release acknowledgement.
    let end = DispatchTime.now() + .milliseconds(Int(timeout))
    var remaining = timeout
    var bytes = [UInt8](repeating: 0, count: limit)
    repeat {
      var item = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
      let ready = poll(&item, 1, remaining)
      if ready == 0 { return .timeout }
      if ready > 0 {
        let n = recv(fd, &bytes, limit, MSG_DONTWAIT)
        if n >= 0 { return .bytes(Data(bytes.prefix(n))) }
      }
      guard errno == EINTR || errno == EAGAIN else { return .failed }
      let now = DispatchTime.now()
      guard now < end else { return .timeout }
      remaining = Int32((end.uptimeNanoseconds - now.uptimeNanoseconds) / 1_000_000)
    } while remaining > 0
    return .timeout
  }

  func end() { shutdown(fd, SHUT_WR) }
}

// The tag is a single-use capability shared only by this owner and the
// same signed executable. The child has no path for sending a down.
public final class KeyWatch {
  static let heldLimit = 5000
  static let pulseLimit = DispatchTimeInterval.milliseconds(100)

  struct Binding: Codable {
    let parent: pid_t
    let target: pid_t
    let launched: UInt64
    let tag: Int64
    let code: CGKeyCode
    let hold: Int
    var pointer: PointerPair? = nil
    var key: String? = nil
    var modifiers: [String]? = nil

    private var identified: Bool {
      parent > 1 && target > 1 && target != parent && tag > 0
    }

    func heldKey(layout: () throws -> KeyboardLayout = KeyboardLayout.current) throws -> HeldKey {
      guard identified, launched > 0, hold == KeyWatch.heldLimit, pointer == nil, let key, let modifiers
      else { throw Refusal.forbidden }
      let binding = try HeldKey(key, modifiers, layout: layout())
      try demand(binding.stroke.code == code)
      return binding
    }

    var current: Bool { ProcessRef.started(target) == launched }
    var valid: Bool {
      guard identified else { return false }
      if let pointer {
        return key == nil && modifiers == nil && code == 0 && pointer.valid
          && (pointer.acceptsAtomicHold(hold)
            || (hold == KeyWatch.heldLimit && pointer.end == nil && pointer.clicks == 1))
      }
      return (try? heldKey()) != nil
    }
  }

  private let link: WatchLink
  private let child: Process
  private let down: CGEvent
  private let windowPress: WindowPointerPress?
  private let config: Binding

  static func helper() -> Process {
    let child = Process()
    child.executableURL = Bundle.main.executableURL
    child.arguments = ["--key-watch"]
    child.environment = [:]
    return child
  }

  static func identity(_ pid: pid_t) -> Data? {
    let flags = SecCSFlags()
    let attrs = [kSecGuestAttributePid as String: NSNumber(value: pid)]
    var guest: SecCode?
    var disk: SecStaticCode?
    var info: CFDictionary?
    guard ProcessRef.started(pid) != nil,
      SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, flags, &guest) == errSecSuccess,
      let guest, SecCodeCheckValidity(guest, flags, nil) == errSecSuccess,
      SecCodeCopyStaticCode(guest, flags, &disk) == errSecSuccess, let disk,
      SecCodeCopySigningInformation(disk, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
        == errSecSuccess,
      let digest = (info as? [String: Any])?[kSecCodeInfoUnique as String] as? Data,
      digest.count >= 20
    else { return nil }
    return digest
  }

  init(_ config: Binding, child: Process) throws {
    self.config = config
    self.child = child
    guard config.parent == getpid(), config.valid, config.current, let own = Self.identity(getpid())
    else { throw Refusal.unavailable }
    windowPress = try WindowPointerPress.prepare(config, releasing: false)
    if let pair = config.pointer {
      down = try pair.event(pair.button.down, at: pair.start, tag: config.tag)
    } else {
      down = try config.heldKey().events(tag: config.tag, target: config.target).down
    }
    var sockets: [Int32] = [-1, -1]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else { throw Refusal.unavailable }
    let peer = FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true)
    link = try WatchLink(sockets[0])
    child.standardInput = peer
    child.standardOutput = FileHandle.nullDevice
    child.standardError = FileHandle.nullDevice
    try child.run()
    try peer.close()
    guard Self.identity(child.processIdentifier) == own,
      link.send(try JSONEncoder().encode(config)), link.read(1500) == Data([1]), child.isRunning
    else { throw Refusal.unavailable }
    WindowActivity.registerRelease(sender: child.processIdentifier, target: config.target, tag: config.tag)
  }

  var ready: Bool {
    child.isRunning && config.current && CGPreflightPostEventAccess()
      && CGPreflightListenEventAccess()
      && (config.pointer == nil ? (try? KeyboardPlan.released(config.code)) != nil : PointerPair.released)
  }

  func postPointer(allowed: (DispatchTime) -> Bool) throws -> DispatchTime {
    guard config.pointer != nil else { throw Refusal.forbidden }
    let now = DispatchTime.now()
    guard allowed(now) else { throw WatchLink.NotPosted() }
    try link.beginPost()
    if let windowPress {
      guard windowPress.post(down.type, at: down.location) else { throw WatchLink.NotPosted() }
    } else {
      down.timestamp = now.uptimeNanoseconds
      down.postToPid(config.target)
    }
    return now
  }

  // The guardian may time out while the worker is still checking focus or
  // posting. Closing the write half cancels a late post and leaves the child
  // responsible for any down already in flight.
  private let state = NSLock()
  private var posted = false
  private var ended = false

  func postHeld() -> Bool {
    guard windowPress == nil, config.hold == Self.heldLimit, config.pointer?.end == nil, ready, state.withLock({
      guard !posted, !ended, link.send(Data([1])) else { return false }
      posted = true
      return true
    }) else { return false }
    down.timestamp = DispatchTime.now().uptimeNanoseconds
    down.postToPid(config.target)
    return link.read(65) == Data([4]) && config.current && child.isRunning
  }

  func endHeld() -> Bool {
    let sent = state.withLock {
      ended = true
      link.end()
      return posted
    }
    guard sent else { return true }
    if config.pointer != nil { return pointerAck() == .completed }
    return confirmedRelease()
  }

  var alive: Bool { child.isRunning && config.current }

  private var acceptedDrag = false
  func drag(to point: CGPoint, check: () -> Bool) -> Bool {
    if !acceptedDrag {
      guard link.read(60) == Data([4]) else { return false }
      acceptedDrag = true
    }
    guard let pair = config.pointer, pair.end != nil else { return false }
    if let windowPress {
      guard ready, check(), link.send(Data([1])),
        windowPress.post(pair.button.drag, at: point) else { return false }
      // No subsequent segment until the independent watcher saw this
      // exact tagged step at the original window.
      return link.read(60) == Data([5])
    }
    guard let event = try? pair.event(pair.button.drag, at: point, tag: config.tag),
      ready, check(), link.send(Data([1])) else { return false }
    event.timestamp = DispatchTime.now().uptimeNanoseconds
    event.postToPid(config.target)
    return true
  }
  func pointerAck() -> KeyGuardian.Result {
    var response = link.read(260)
    // Cancellation may arrive before the first motion consumed the down.
    if response == Data([4]) { response = link.read(200) }
    guard let ack = response, config.current, PointerPair.released else { return .isolated }
    return ack == Data([2]) ? .completed : ack == Data([3]) ? .interrupted : .isolated
  }

  func heartbeat() { _ = link.send(Data([1])) }
  func end() { link.end() }
  func confirmed() -> Bool {
    switch link.receive(260, limit: 1) {
    case .timeout: InputDiagnostic.releaseFailure(.ackTimeout)
    case .failed: InputDiagnostic.releaseFailure(.channel)
    case .bytes(let ack):
      guard ack == Data([2]) else {
        InputDiagnostic.releaseFailure(ack.isEmpty ? .ackClosed : .invalidAck)
        return false
      }
      if config.current { return true }
      InputDiagnostic.releaseFailure(.targetChanged)
    }
    return false
  }

  func confirmedRelease() -> Bool {
    guard confirmed() else { return false }
    guard (try? KeyboardPlan.released(config.code)) != nil else {
      InputDiagnostic.releaseFailure(.keyStillHeld)
      return false
    }
    return true
  }

  static func receive() throws -> (WatchLink, Binding) {
    let parent = getppid()
    guard parent > 1, let own = identity(getpid()), identity(parent) == own,
      let link = try? WatchLink(STDIN_FILENO), let packet = link.read(1500, limit: 512),
      let config = try? JSONDecoder().decode(Binding.self, from: packet),
      config.parent == parent, config.valid, config.current, getppid() == parent
    else { throw Refusal.unavailable }
    return (link, config)
  }

  public static func run() throws {
    let (link, config) = try receive()
    let watch = try LoginLock.watching(LoginLock.loginPath())
    defer { withExtendedLifetime(watch) {} }
    guard watch.current, getppid() == config.parent, CGPreflightPostEventAccess(), CGPreflightListenEventAccess() else {
      throw Refusal.unavailable
    }
    if let pointer = config.pointer {
      return try PointerReceipt.run(link, config: config, pair: pointer)
    }
    let receipt = try HeldKeyReceipt(config.heldKey(), sender: config.parent,
      target: config.target, tag: config.tag)
    let up = try receipt.events().up
    let tap = try receipt.install(config.target)
    defer { withExtendedLifetime(receipt) { CFMachPortInvalidate(tap) } }
    guard config.current, link.send(Data([1])) else { throw Refusal.unavailable }
    let ok = monitor(
      link, hold: config.hold, receipt: receipt,
      canRelease: {
        CGPreflightPostEventAccess() && !CGEventSource.keyState(.hidSystemState, key: config.code)
          && config.current
      },
      release: {
        up.timestamp = DispatchTime.now().uptimeNanoseconds
        up.postToPid(config.target)
      })
    guard ok else { throw Refusal.unconfirmed }
    guard config.current else {
      InputDiagnostic.releaseFailure(.targetChanged)
      throw Refusal.unconfirmed
    }
    guard (try? KeyboardPlan.released(config.code)) != nil else {
      InputDiagnostic.releaseFailure(.keyStillHeld)
      throw Refusal.unconfirmed
    }
    guard link.send(Data([2])) else {
      InputDiagnostic.releaseFailure(.ackWrite)
      throw Refusal.unconfirmed
    }
  }

  // Main thread of the watcher. Keep pumping the PID-local tap even if
  // the sender is stuck inside postToPid, suspended, or already dead.
  static func monitor(
    _ link: WatchLink, hold: Int, receipt: PressReceipt, dragging: Bool = false,
    onFailure: (InputDiagnostic.ReleaseProblem) -> Void = InputDiagnostic.releaseFailure,
    canRelease: () -> Bool, release: () -> Void
  ) -> Bool {
    func fail(_ issue: InputDiagnostic.ReleaseProblem) -> Bool {
      onFailure(issue)
      return false
    }
    var heartbeat: DispatchTime?
    var deadline: DispatchTime?
    var ended = false
    var lost: InputDiagnostic.ReleaseProblem?
    var until = DispatchTime.now() + .seconds(5)
    repeat {
      CFRunLoopRunInMode(.defaultMode, 0.002, false)
      let now = DispatchTime.now()
      if !ended {
        if let heartbeat, now >= heartbeat {
          lost = .heartbeat
          ended = true
        } else {
          switch link.receive(0, limit: 128) {
          case .timeout: break
          case .bytes(let pulse) where !pulse.isEmpty && pulse.allSatisfy({ $0 == 1 }):
            if heartbeat == nil { until = now + .milliseconds(200) }
            heartbeat = now + pulseLimit
          case .bytes(let pulse):
            if !pulse.isEmpty { lost = .channel }
            ended = true
          case .failed:
            lost = .channel
            ended = true
          }
          if ended && heartbeat == nil { return fail(lost ?? .missingDown) }
        }
      }
      if receipt.held {
        if deadline == nil {
          deadline = now + .milliseconds(hold)
          // Only a tagged down authorizes an acknowledgement. A dead
          // parent cannot consume it, but still needs its matching up.
          // A maximum-duration drag also lasts heldLimit. Acknowledge
          // the tagged down exactly once before the first move.
          if (dragging || hold == heldLimit) && !receipt.finished { _ = link.send(Data([4])) }
        }
        if ended || receipt.finished || now >= (deadline ?? now) {
          guard heartbeat != nil, canRelease() else { return fail(.unsafeRelease) }
          release()
          let limit = DispatchTime.now() + .milliseconds(180)
          repeat {
            CFRunLoopRunInMode(.defaultMode, 0.002, false)
          } while !receipt.finished && DispatchTime.now() < limit
          let exact = receipt.received()
          if let lost { return fail(lost) }
          guard receipt.finished, DispatchTime.now() <= limit else { return fail(.missingUp) }
          return exact || fail(.invalidUp)
        }
      } else if receipt.finished || now >= until {
        return fail(receipt.finished ? .invalidDown : .missingDown)
      }
    } while true
  }
}
