import AppKit

// A snapshot stays in the watcher. Only the owner can decide whether a
// publication still matches the original marker, generation and contents.
protocol ClipboardTransaction: AnyObject {
  var owns: Bool { get }
  func publish(_ text: String, valid: () -> Bool, beforeClear: () throws -> Void) throws
  func finish(exclusive: () -> Bool) -> Clipboard.Cleanup
}

extension Clipboard: ClipboardTransaction {}

// Only a peer of the same signed executable on an inherited socket can
// request a transaction. EOF, a broken handshake and expiry all run cleanup.
// The login lease protects the executor. A separate lock covers orphan cleanup.
public final class ClipboardWatch {
  private let child: Process
  private let link: WatchLink
  private let lock = NSLock()
  private var settled: Clipboard.Cleanup?
  private enum Phase { case idle, starting, published, ended }
  private var phase = Phase.idle
  private var pendingReply: UInt8?
  private var timeout: Task<Void, Never>?

  private func expect(_ value: UInt8, timeout: Int32) -> Bool {
    pendingReply = value
    guard let byte = link.read(timeout)?.first else { return false }
    pendingReply = nil
    if byte == value { return true }
    settled = Clipboard.Cleanup(rawValue: byte) ?? .failed
    return false
  }

  init(child: Process) throws {
    self.child = child
    guard let own = KeyWatch.identity(getpid()) else { throw Refusal.unavailable }
    var sockets: [Int32] = [-1, -1]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else { throw Refusal.unavailable }
    link = try WatchLink(sockets[0])
    let peer = FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true)
    child.standardInput = peer
    child.standardOutput = FileHandle.nullDevice
    child.standardError = FileHandle.nullDevice
    try child.run()
    try peer.close()
    guard KeyWatch.identity(child.processIdentifier) == own, link.read(1500) == Data([1])
    else { throw Refusal.unavailable }
  }

  static func start() throws -> ClipboardWatch {
    let child = KeyWatch.helper()
    child.arguments = ["--clipboard-watch"]
    return try ClipboardWatch(child: child)
  }

  // A blocked AX call must not keep the temporary pasteboard alive.
  // Half-close only our single-use socket. The watcher still performs the
  // ownership checks and sends the independent cleanup acknowledgement.
  func expire(at deadline: ContinuousClock.Instant) {
    lock.withLock {
      timeout?.cancel()
      timeout = Task.detached { [weak link] in
        do { try await Task.sleep(until: deadline, clock: .continuous) }
        catch { return }
        link?.end()
      }
    }
  }

  func begin(_ text: String, willPublish: () -> Void = {}, validate: () throws -> Void) throws {
    try lock.withLock {
      guard phase == .idle else { throw Refusal.stale }
      phase = .starting
    }
    try TextWrite.validate(text)
    try validate()
    try lock.withLock {
      guard phase == .starting, link.send(Data(text.utf8) + Data([0])), expect(2, timeout: 1200)
      else { throw Refusal.unavailable }
    }
    try validate()
    try lock.withLock {
      guard phase == .starting else { throw Refusal.stale }
      willPublish()
      guard link.send(Data([2])), expect(3, timeout: 500)
      else { throw Refusal.stale }
      phase = .published
    }
  }

  func owned() -> Bool {
    lock.withLock {
      guard phase == .published else { return false }
      guard child.isRunning, link.send(Data([3])), expect(3, timeout: 100) else {
        phase = .ended
        link.end()
        return false
      }
      return true
    }
  }

  func finish() -> Clipboard.Cleanup {
    lock.withLock {
      phase = .ended
      link.end()
      timeout?.cancel()
      if let settled { return settled }
      // Only one reply can be in flight. A late acknowledgement is neither
      // renewed ownership nor the watcher's final cleanup status.
      let until = DispatchTime.now().uptimeNanoseconds + 500_000_000
      var reply = link.read(500)?.first
      if let pendingReply, reply == pendingReply {
        let now = DispatchTime.now().uptimeNanoseconds
        reply = link.read(now < until ? Int32((until - now) / 1_000_000) : 0)?.first
      }
      let result = reply.flatMap(Clipboard.Cleanup.init(rawValue:)) ?? .failed
      settled = result
      return result
    }
  }

  static func receive() throws -> WatchLink {
    let pid = getppid()
    guard pid > 1, let own = KeyWatch.identity(getpid()), KeyWatch.identity(pid) == own,
      let link = try? WatchLink(STDIN_FILENO), getppid() == pid
    else { throw Refusal.unavailable }
    return link
  }

  public static func run() throws {
    let link = try receive()
    // Pin the execution epoch before acknowledging readiness. The executor
    // rechecks its own epoch after that acknowledgement and before sending text.
    let control = try DesktopControl(loginPath: LoginLock.loginPath())
    let lock = try LoginLock(clipboard: true)
    try withExtendedLifetime(lock) {
      try serve(
        link, current: { control.current }, exclusive: { lock.current },
        recheck: {
          lock.current && desktopAvailable() && Clipboard.permitted && Permissions.accessibilityGranted
        }
      ) {
        guard lock.current, desktopAvailable(), Permissions.accessibilityGranted, Clipboard.permitted
        else {
          throw Refusal.unavailable
        }
        return try Clipboard(.general)
      }
    }
  }

  static func serve(
    _ link: WatchLink, current: () -> Bool, exclusive: () -> Bool = { true }, recheck: () -> Bool = { true },
    snapshot: () throws -> Clipboard
  ) throws {
    try serve(send: link.send, read: link.read, pump: {
      CFRunLoopRunInMode(.defaultMode, 0.005, false)
    }, current: current, exclusive: exclusive, recheck: recheck, snapshot: snapshot)
  }

  static func serve(
    send: (Data) -> Bool, read: (Int32, Int) -> Data?, pump: () -> Void,
    current: () -> Bool, exclusive: () -> Bool, recheck: () -> Bool,
    snapshot: () throws -> any ClipboardTransaction
  ) throws {
    func active() -> Bool { current() && exclusive() }
    var transaction: (any ClipboardTransaction)?
    func settle() -> Clipboard.Cleanup {
      guard let transaction else { return .restored }
      // Revocation and EOF must still return an owned clipboard. A replaced
      // lock path, however, may already have admitted a different watcher.
      guard exclusive() else { return .failed }
      let result = transaction.finish(exclusive: exclusive)
      return exclusive() ? result : .failed
    }
    guard active(), send(Data([1])) else { return }
    defer { _ = send(Data([settle().rawValue])) }
    var data = Data()
    let deadline = ContinuousClock.now + .seconds(2)
    repeat {
      guard .now < deadline, let chunk = read(1500, 4097), !chunk.isEmpty else {
        return
      }
      data.append(chunk)
      guard data.count <= 4097 else { throw Refusal.forbidden }
    } while data.last != 0
    guard let text = String(data: data.dropLast(), encoding: .utf8) else { return }
    try TextWrite.validate(text)
    func connected() -> Bool {
      active() && .now < deadline && read(0, 1) == nil
    }
    guard connected(), recheck(), connected() else { throw Refusal.stale }
    let backup = try snapshot()
    transaction = backup
    try backup.publish(text, valid: connected) {
      // Revalidate in the executor after materializing even a slow backup.
      guard active(), .now < deadline, send(Data([2])), read(1000, 1) == Data([2])
      else { throw Refusal.stale }
      // The socket reply can arrive before AppKit processes the original
      // owner's in-place edits. Pump the watcher before the final permission
      // and byte checks. This does not establish ownership or authorize a write.
      pump()
      guard recheck(), .now < deadline else { throw Refusal.stale }
    }
    // Reading the marker and payload can block. An earlier permission
    // sample cannot authorize an acknowledgement after that read.
    func owns() -> Bool {
      active() && recheck() && backup.owns && recheck() && active()
    }
    guard owns(), connected(), send(Data([3])) else { return }
    let expiry = ContinuousClock.now + .seconds(2)
    var idle = ContinuousClock.now + .milliseconds(1200)
    while .now < min(expiry, idle), active() {
      guard let request = read(20, 1) else { continue }
      guard request == Data([3]), owns(), .now < min(expiry, idle),
        send(Data([3])) else { return }
      idle = .now + .milliseconds(1200)
    }
  }
}
