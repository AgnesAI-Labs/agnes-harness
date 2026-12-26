import AppKit
import ScreenCaptureKit

// A screenshot target bound to the owner process and exact WindowServer ID.
// Geometry is read around the capture; Space/AX exposure is not required.
struct WindowScreenshotTarget {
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
    guard CGPreflightScreenCaptureAccess() else { throw Refusal.forbidden }
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(
        false, onScreenWindowsOnly: false)
    } catch {
      throw WindowUnavailable()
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
    maxEdge: Int, deadline: DispatchTime, check: @escaping () throws -> Void
  ) async throws -> Frame {
    guard (8...1456).contains(maxEdge) else { throw Refusal.forbidden }
    guard #available(macOS 14.2, *) else { throw WindowUnavailable() }
    let source = try await resolve(check)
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
    let start = ContinuousClock.now
    let image: CGImage
    do {
      image = try await SCScreenshotManager.captureImage(
        contentFilter: filter, configuration: config)
    } catch {
      throw WindowUnavailable()
    }
    func live() throws {
      try check()
      guard Frame.fresh(start) else { throw WindowChanged() }
    }
    func revalidate() async throws {
      let after = try await resolve(live)
      let latest = SCContentFilter(desktopIndependentWindow: after)
      try surface.verify(CaptureSurface(window: after.windowID, bounds: after.frame,
        content: latest.contentRect, scale: CGFloat(latest.pointPixelScale)),
        geometry: geometry, width: image.width, height: image.height)
      try validate()
      try live()
    }
    try live()
    guard image.width == geometry.width, image.height == geometry.height else {
      throw WindowChanged()
    }
    try await revalidate()
    let frame = try Frame.encode(
      image, window: surface.window, bounds: geometry.bounds, captured: start,
      reveals: [geometry.bounds], numbered: false, thumbnail: false,
      maxBytes: 128 * 1024, masked: false, check: live)
    try await revalidate()
    try live()
    _ = deadline
    return frame
  }

  func captureBlocking(
    maxEdge: Int = 1456, deadline: DispatchTime, check: @escaping () throws -> Void
  ) throws -> Frame {
    let end = min(deadline, DispatchTime.now() + CaptureGate.limit)
    return try CaptureGate.shared.run(deadline: end, check: check) {
      try await self.capture(maxEdge: maxEdge, deadline: end, check: check)
    }
  }
}
