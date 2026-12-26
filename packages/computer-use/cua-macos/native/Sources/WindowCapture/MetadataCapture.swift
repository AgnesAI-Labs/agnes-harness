import AppKit
import ScreenCaptureKit

// A window known only through WindowServer metadata. Capture binds the exact
// owner process, normal layer, number and geometry on both sides of the
// system capture; it does not manufacture an AX identity or screen placement.
struct MetadataScreenshotTarget {
  let owner: ProcessRef
  let id: CGWindowID
  let bounds: CGRect

  static func live(owner: ProcessRef, id: CGWindowID) throws -> Self? {
    guard id != kCGNullWindowID, owner.pid > 1 else { throw Refusal.stale }
    _ = try owner.validate()
    guard let records = try? WindowLayer.catalog(pid: owner.pid) else {
      throw Refusal.unavailable
    }
    let matches = records.filter { $0.0.id == id }
    guard matches.count == 1, let match = matches.first else { return nil }
    let layer = match.0
    guard layer.pid == owner.pid, layer.layer == 0, layer.alpha == 1,
      layer.bounds.isFiniteRect, !layer.bounds.isEmpty else { return nil }
    guard !PixelControl.sensitive(match.1) else { throw Refusal.forbidden }
    return Self(owner: owner, id: id, bounds: layer.bounds)
  }

  func validate() throws {
    guard let current = try Self.live(owner: owner, id: id), current.bounds == bounds,
      current.owner.bundle == owner.bundle
    else { throw Refusal.stale }
  }

  private func resolve(_ check: () throws -> Void) async throws -> SCWindow {
    try check()
    guard CGPreflightScreenCaptureAccess() else { throw Refusal.forbidden }
    let content = try await SCShareableContent.excludingDesktopWindows(
      true, onScreenWindowsOnly: false)
    try check()
    try validate()
    let match = try CaptureSource.select(content.windows, id: id, pid: owner.pid) {
      ($0.windowID, $0.owningApplication?.processID)
    }
    guard match.windowLayer == 0, match.frame == bounds else { throw Refusal.stale }
    if let bundle = match.owningApplication?.bundleIdentifier, bundle != owner.bundle {
      throw Refusal.stale
    }
    try check()
    return match
  }

  private func capture(
    maxEdge: Int, deadline: DispatchTime, check: @escaping () throws -> Void
  ) async throws -> Frame {
    guard (8...1456).contains(maxEdge) else { throw Refusal.forbidden }
    guard #available(macOS 14.2, *) else { throw Refusal.unavailable }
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
    let image = try await SCScreenshotManager.captureImage(
      contentFilter: filter, configuration: config)
    func live() throws {
      try check()
      guard Frame.fresh(start) else { throw Refusal.stale }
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
    guard image.width == geometry.width, image.height == geometry.height, hasContent(image)
    else { throw Refusal.unavailable }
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
