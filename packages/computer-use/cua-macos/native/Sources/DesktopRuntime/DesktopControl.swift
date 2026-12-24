import Foundation

// Separate from the exclusive execution lock. One append per stop, independent
// of homes, profiles, queue progress and the health of the current lock owner.
// A connection pins both the file incarnation and its length before pairing.
final class DesktopControl {
  struct Stamp: Codable, Equatable {
    let instance: String
    let controlEpoch: Int
  }

  struct Receipt: Encodable {
    let controlEpoch: Int
    let stopped = true
    let cleanup: String
    let isolated: Bool
    // Releasing input cannot prove that an earlier OS request had no effect.
    let outcome = "unknown"
    let inFlight = "unknown"
  }

  let stamp: Stamp
  private let fd: Int32
  private let path: String
  private let loginPath: String

  init(loginPath: String, expected: Stamp? = nil) throws {
    self.loginPath = loginPath
    path = loginPath + ".control"
    let file = open(path, O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_APPEND | O_RDWR | O_NONBLOCK, 0o600)
    guard file >= 0 else { throw Refusal.unavailable }
    do {
      stamp = try Self.read(file, path)
    } catch {
      close(file)
      throw error
    }
    fd = file
    if let expected {
      guard stamp == expected else { throw Refusal.stale }
      try betweenStops {}
    }
  }

  deinit { close(fd) }

  // Never retire an interrupted press during a stop's cleanup window.
  // Keep all desktop sampling and waiting outside this critical section.
  func betweenStops(_ body: () throws -> Void) throws {
    guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { throw Refusal.unavailable }
    defer { flock(fd, LOCK_UN) }
    guard current else { throw Refusal.stale }
    try body()
  }

  private static func read(_ fd: Int32, _ path: String) throws -> Stamp {
    var file = stat()
    var name = stat()
    guard fstat(fd, &file) == 0, file.st_uid == getuid(), file.st_nlink == 1,
      file.st_mode & S_IFMT == S_IFREG, file.st_mode & 0o077 == 0,
      lstat(path, &name) == 0, name.st_dev == file.st_dev, name.st_ino == file.st_ino,
      file.st_size >= 0, file.st_size < Int32.max
    else { throw Refusal.unavailable }
    let birth = file.st_birthtimespec
    return Stamp(
      instance: "\(file.st_dev).\(file.st_ino).\(birth.tv_sec).\(birth.tv_nsec)",
      controlEpoch: Int(file.st_size))
  }

  var current: Bool { (try? Self.read(fd, path)) == stamp }

  // Also interrupt a blocked AppKit selection or work pipe. This watcher is
  // never the only gate: each dequeue and final dispatch checks synchronously.
  func watch(_ stopped: @escaping () -> Void) -> DispatchSourceTimer {
    let timer = DispatchSource.makeTimerSource(queue: .global(qos: .userInteractive))
    timer.schedule(deadline: .now(), repeating: .milliseconds(20))
    timer.setEventHandler { [self] in
      if !current { stopped() }
    }
    timer.resume()
    return timer
  }

  func stopAll() throws -> Receipt {
    // Concurrent stops share this gate and each gets a distinct append.
    // A suspended binder already excludes new connections. It must never
    // prevent invalidation, even if it sits on the exclusive lock forever.
    var gated = flock(fd, LOCK_SH | LOCK_NB) == 0
    defer { if gated { flock(fd, LOCK_UN) } }
    var byte: UInt8 = 1
    guard write(fd, &byte, 1) == 1 else { throw Refusal.unavailable }
    if !gated { gated = flock(fd, LOCK_SH | LOCK_NB) == 0 }
    let next = try Self.read(fd, path)
    guard next.instance == stamp.instance, next.controlEpoch > stamp.controlEpoch else {
      throw Refusal.unavailable
    }
    // Only the execution lock owner can clear a press after cleanup.
    // Never repair, truncate or infer from EOF.
    let limit = ContinuousClock.now + .milliseconds(700)
    repeat {
      if let owner = try? LoginLock(path: loginPath) {
        let clear = withExtendedLifetime(owner) {
          owner.current && (try? owner.marker.snapshot()) != nil
        }
        if clear {
          return Receipt(controlEpoch: next.controlEpoch, cleanup: "clear", isolated: false)
        }
        break
      }
      usleep(10_000)
    } while ContinuousClock.now < limit
    return Receipt(controlEpoch: next.controlEpoch, cleanup: "unknown", isolated: true)
  }
}

public enum LocalStop {
  public static func snapshot() throws -> Data {
    let control = try DesktopControl(loginPath: LoginLock.loginPath())
    return try JSONEncoder().encode(control.stamp)
  }

  public static func stopAll() throws -> Data {
    let control = try DesktopControl(loginPath: LoginLock.loginPath())
    return try JSONEncoder().encode(control.stopAll())
  }
}
