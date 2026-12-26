import AppKit
import ScreenCaptureKit
import os

private let captureLog = Logger(subsystem: "ai.agnes.computer-use", category: "screenshot")

private func measured<T>(_ stage: String, _ work: () async throws -> T) async throws -> T {
  let start = ContinuousClock.now
  defer {
    let elapsed = start.duration(to: .now)
    captureLog.debug("stage=\(stage, privacy: .public) elapsed=\(String(describing: elapsed), privacy: .public)")
  }
  do { return try await work() }
  catch {
    if let failure = error as? CaptureProviderFailure {
      captureLog.error("stage=\(stage, privacy: .public) domain=\(failure.domain, privacy: .public) code=\(failure.code)")
    } else {
      captureLog.error("stage=\(stage, privacy: .public) error=\(String(describing: type(of: error)), privacy: .public)")
    }
    throw error
  }
}

// A screenshot target bound to the owner process and exact WindowServer ID.
// Geometry is read around the capture; Space/AX exposure is not required.
struct WindowScreenshotTarget {
  static let timeout: Double = 8
  static let pngLimit = 2 * 1024 * 1024
  let owner: ProcessRef
  let id: CGWindowID
  let bounds: CGRect

  static func live(owner: ProcessRef, id: CGWindowID) throws -> Self {
    guard id != kCGNullWindowID, owner.pid > 1 else { throw WindowUnavailable() }
    do { _ = try owner.validate() } catch { throw WindowUnavailable() }
    let records: [(WindowLayer, String)]
    do { records = try WindowLayer.catalog(pid: owner.pid) } catch { throw WindowUnavailable() }
    let matches = records.filter { $0.0.id == id }
    guard matches.count == 1, let match = matches.first else { throw WindowUnavailable() }
    let layer = match.0
    guard layer.pid == owner.pid, layer.bounds.isFiniteRect, !layer.bounds.isEmpty else {
      throw WindowUnavailable()
    }
    guard !PixelControl.sensitive(match.1) else { throw Refusal.forbidden }
    return Self(owner: owner, id: id, bounds: layer.bounds)
  }

  func validate() throws {
    let current = try Self.live(owner: owner, id: id)
    guard current.owner.bundle == owner.bundle else { throw WindowUnavailable() }
    guard current.bounds == bounds else { throw WindowChanged() }
  }

  private func resolve(_ check: () throws -> Void) async throws -> SCWindow {
    try check()
    guard CGPreflightScreenCaptureAccess() else { throw AXPermissionDenied() }
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(
        false, onScreenWindowsOnly: false)
    } catch {
      try check()
      guard CGPreflightScreenCaptureAccess() else { throw AXPermissionDenied() }
      throw CaptureProviderFailure(.enumeration, error)
    }
    try check()
    try validate()
    guard let match = content.windows.first(where: {
      $0.windowID == id && $0.owningApplication?.processID == owner.pid
    }) else { throw WindowUnavailable() }
    guard match.frame == bounds else { throw WindowChanged() }
    if let bundle = match.owningApplication?.bundleIdentifier, bundle != owner.bundle {
      throw WindowChanged()
    }
    try check()
    return match
  }

  private func capture(
    maxEdge: Int, check: @escaping () throws -> Void
  ) async throws -> Frame {
    guard (8...1456).contains(maxEdge) else { throw Refusal.forbidden }
    guard #available(macOS 14.2, *) else { throw WindowUnavailable() }
    let source = try await measured("shareable-content") { try await resolve(check) }
    guard source.windowID != kCGNullWindowID, owner.pid != getpid() else {
      throw Refusal.forbidden
    }
    let filter = SCContentFilter(desktopIndependentWindow: source)
    let surface = CaptureSurface(window: source.windowID, bounds: source.frame,
      content: filter.contentRect, scale: CGFloat(filter.pointPixelScale))
    let geometry = try surface.geometry(maxEdge: maxEdge)
    let config = SCStreamConfiguration()
    config.width = geometry.width
    config.height = geometry.height
    config.showsCursor = false
    config.capturesAudio = false
    config.includeChildWindows = false
    config.ignoreShadowsSingleWindow = true
    config.ignoreGlobalClipSingleWindow = false
    try Task.checkCancellation()
    try check()
    let captured = ContinuousClock.now
    let image = try await measured("capture-image") {
      do {
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
      } catch {
        try check()
        guard CGPreflightScreenCaptureAccess() else { throw AXPermissionDenied() }
        throw CaptureProviderFailure(.image, error)
      }
    }
    try check()
    guard image.width == geometry.width, image.height == geometry.height else { throw WindowChanged() }
    let frame = try await measured("png-encode") {
      do {
        return try Frame.encode(
          image, window: surface.window, bounds: geometry.bounds, captured: captured,
          reveals: [geometry.bounds], numbered: false, thumbnail: false,
          maxBytes: Self.pngLimit, masked: false, lifetime: .seconds(Self.timeout), check: check)
      } catch Refusal.unavailable {
        try check()
        throw CaptureEncodingFailure()
      }
    }
    try await measured("postflight") {
      try check()
      guard CGPreflightScreenCaptureAccess() else { throw AXPermissionDenied() }
      try validate()
      try check()
    }
    captureLog.debug("pngBytes=\(frame.png.count) width=\(frame.width) height=\(frame.height)")
    return frame
  }

  func captureBlocking(
    maxEdge: Int = 1456, check: @escaping () throws -> Void
  ) throws -> Frame {
    let end = DispatchTime.now() + Self.timeout
    return try CaptureGate.shared.run(timeout: Self.timeout, deadline: end, check: check) {
      try await self.capture(maxEdge: maxEdge) {
        try Task.checkCancellation()
        try check()
        guard DispatchTime.now() < end else { throw CaptureTimeout() }
      }
    }
  }
}
