import AppKit
import OSLog

// AX timeouts belong to an element. Do not leak a shortened request
// deadline into later observations of the same element.
enum AXMessaging {
  static let defaultTimeout: Float = 3
  @TaskLocal static var deadline: ContinuousClock.Instant?
  private static let log = Logger(subsystem: "ai.agnes.computer-use", category: "input")

  static func timeout(limit: Float = defaultTimeout) throws -> Float {
    try Task.checkCancellation()
    guard let deadline else { return limit }
    let remaining = ContinuousClock.now.duration(to: deadline)
    guard remaining > .zero else { throw Refusal.unavailable }
    return min(limit, Float(remaining / .seconds(1)))
  }

  static func send(setTimeout: (Float) -> AXError, write: () -> AXError) throws -> AXError {
    try requireAXSuccess(setTimeout(timeout()))
    defer {
      let reset = setTimeout(defaultTimeout)
      if reset != .success { log.error("AX timeout reset axCode=\(reset.rawValue, privacy: .public)") }
    }
    let status = write()
    if status != .success {
      log.error("AX write axCode=\(status.rawValue, privacy: .public)")
    }
    return status
  }
}

extension AXUIElement {
  func sendAXAction(_ action: String) throws -> AXError {
    try performAXWrite { AXUIElementPerformAction(self, action as CFString) }
  }

  func performAXWrite(_ write: () -> AXError) throws -> AXError {
    try AXMessaging.send(setTimeout: { AXUIElementSetMessagingTimeout(self, $0) }, write: write)
  }
}
