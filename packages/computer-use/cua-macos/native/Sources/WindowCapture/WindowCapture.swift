import AppKit
import ScreenCaptureKit

struct Frame {
  let window: CGWindowID
  let bounds: CGRect
  let captured: ContinuousClock.Instant
  let png: Data
  let width, height: Int
  let regions: [CGRect]
  let thumbnail: ObservationThumbnail?
  var lifetime: Duration = .seconds(3)
  // Only the transient frame retains the independent AX proof and call deadline.
  // Neither the serialized result nor a wait digest can carry this closure.
  var verifyPrivacy: (() throws -> Void)? = nil

  static func fresh(_ start: ContinuousClock.Instant, now: ContinuousClock.Instant = .now,
    lifetime: Duration = .seconds(3)) -> Bool
  {
    start <= now && start > now - lifetime
  }

  // The image came from a desktop-independent filter. Recheck its binding
  // at delivery without applying the foreground pointer hit-test policy.
  func checkDelivery(id: CGWindowID?, bounds: CGRect, current: Bool,
    now: ContinuousClock.Instant = .now) throws
  {
    guard window != kCGNullWindowID, window == id, self.bounds == bounds, current,
      Self.fresh(captured, now: now, lifetime: lifetime) else { throw Refusal.stale }
    try verifyPrivacy?()
    try Task.checkCancellation()
  }
}

enum CaptureSource {
  case sample(reveal: CGRect)
  case authorized(WindowIdentity, PixelInspection)
  // Authorized desktop screenshots capture the complete selected window. The
  // accessibility state projection keeps its own sensitive-label redaction.
  case full(WindowIdentity)

  var masked: Bool {
    if case .full = self { return false }
    return true
  }

  static func select<Window>(_ windows: [Window], id: CGWindowID, pid: pid_t,
    identify: (Window) -> (CGWindowID, pid_t?)) throws -> Window
  {
    let matches = windows.filter { identify($0).0 == id }
    guard id != kCGNullWindowID, matches.count == 1, let match = matches.first,
      identify(match).1 == pid else { throw Refusal.ambiguous }
    return match
  }

  func verify(check: () throws -> Void) throws {
    switch self {
    case .authorized(let identity, let inspection):
      try inspection.verify(PixelInspection(identity, check: check))
      guard identity.screenCurrent else { throw Refusal.stale }
    case .full(let identity):
      guard identity.captureCurrent else { throw Refusal.stale }
    case .sample:
      break
    }
    try check()
    guard CGPreflightScreenCaptureAccess() else { throw Refusal.forbidden }
  }

  var reveals: [CGRect] {
    switch self {
    case .sample(let reveal): return [reveal]
    case .authorized(_, let inspection): return inspection.regions.map(\.rect)
    case .full(let identity): return [identity.rect]
    }
  }
}

extension WindowRef {
  private func resolve(_ source: CaptureSource, check: () throws -> Void) async throws -> SCWindow {
    try check()
    guard CGPreflightScreenCaptureAccess() else { throw Refusal.forbidden }
    let content = try await SCShareableContent.excludingDesktopWindows(
      true, onScreenWindowsOnly: false)
    try check()
    try validate()
    guard let bounds = ax.bounds, bounds.isFiniteRect
    else { throw Refusal.unavailable }
    let match: SCWindow
    switch source {
    case .authorized(let identity, _):
      guard let id = identity.screenID, identity.window.binding == binding, identity.rect == bounds
      else { throw Refusal.stale }
      match = try CaptureSource.select(content.windows, id: id, pid: owner.pid) {
        ($0.windowID, $0.owningApplication?.processID)
      }
      guard match.owningApplication?.bundleIdentifier == owner.bundle else { throw Refusal.stale }
    case .full(let identity):
      guard let id = identity.catalogID ?? identity.screenID ?? identity.window.binding.number,
        identity.window.binding == binding, identity.rect == bounds
      else { throw Refusal.stale }
      match = try CaptureSource.select(content.windows, id: id, pid: owner.pid) {
        ($0.windowID, $0.owningApplication?.processID)
      }
      guard match.owningApplication?.bundleIdentifier == owner.bundle else { throw Refusal.stale }
    case .sample:
      // The owned fixture has no desktop catalog binding.
      let candidates = content.windows.filter {
        $0.owningApplication?.processID == owner.pid && $0.windowLayer == 0 && $0.frame == bounds
      }
      guard candidates.count == 1, let only = candidates.first,
        let title = ax.read(kAXTitleAttribute) as? String, title == only.title
      else { throw Refusal.ambiguous }
      match = only
    }
    let onScreen: Bool
    switch source {
    case .full: onScreen = true
    case .authorized, .sample: onScreen = match.isOnScreen
    }
    guard match.windowLayer == 0, match.frame == bounds, onScreen else { throw Refusal.stale }
    try check()
    return match
  }

  private func capture(
    maxEdge: Int, policy: CaptureSource, numbered: Bool, thumbnail: Bool, maxBytes: Int,
    check: () throws -> Void
  ) async throws
    -> Frame
  {
    guard (8...1456).contains(maxEdge) else { throw Refusal.forbidden }
    guard #available(macOS 14.2, *) else { throw Refusal.unavailable }
    let source = try await resolve(policy, check: check)
    // The independent-window filter includes only this exact source. Never
    // depend on NSWindow.sharingType or switch to a display crop.
    guard source.windowID != kCGNullWindowID, owner.pid != getpid() else { throw Refusal.forbidden }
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
    try policy.verify(check: check)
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
      let after = try await resolve(policy, check: live)
      let latest = SCContentFilter(desktopIndependentWindow: after)
      try surface.verify(CaptureSurface(window: after.windowID, bounds: after.frame,
        content: latest.contentRect, scale: CGFloat(latest.pointPixelScale)),
        geometry: geometry, width: image.width, height: image.height)
      try policy.verify(check: live)
    }
    try live()
    guard image.width == geometry.width, image.height == geometry.height, hasContent(image)
    else { throw Refusal.unavailable }
    try await revalidate()
    let frame = try Frame.encode(
      image, window: surface.window, bounds: geometry.bounds, captured: start, reveals: policy.reveals,
      numbered: numbered, thumbnail: thumbnail, maxBytes: maxBytes, masked: policy.masked, check: live)
    try await revalidate()
    try live()
    return frame
  }
}

extension Frame {
  static func encode(
    _ image: CGImage, window: CGWindowID, bounds: CGRect, captured start: ContinuousClock.Instant,
    reveals: [CGRect], numbered: Bool, thumbnail: Bool, maxBytes: Int = FrameStorage.maxPNGBytes,
    masked: Bool = true, lifetime: Duration = .seconds(3), check: () throws -> Void
  ) throws -> Frame {
    let originalEdge = max(image.width, image.height)
    guard originalEdge <= 1456, (1...FrameStorage.maxPNGBytes).contains(maxBytes) else {
      throw Refusal.forbidden
    }
    let source = FrameGeometry(bounds: bounds, width: image.width, height: image.height)
    guard window != kCGNullWindowID, FrameStorage.fits(image), source.validSource,
      reveals.count <= PixelControl.nodeLimit
    else { throw Refusal.unavailable }
    func validate() throws {
      try Task.checkCancellation()
      try check()
      try Task.checkCancellation()
      guard fresh(start, lifetime: lifetime) else { throw Refusal.stale }
    }

    // Only the first draw may touch raw pixels. Resampling must never blend
    // hidden neighbors into a visible region. Recompute each output clip from AX.
    try validate()
    let sourceRegions = masked ? try reveals.map { try source.pixels($0, inset: 2) } : []
    if masked { try source.validateRegions(sourceRegions) }
    let protected = masked ? try maskedWindow(image, geometry: source, regions: sourceRegions) : image
    var edge = originalEdge
    while edge >= 8 {
      try validate()
      let width = image.width * edge / originalEdge
      let height = image.height * edge / originalEdge
      guard min(width, height) >= 8 else { throw Refusal.unavailable }
      let geometry = FrameGeometry(bounds: bounds, width: width, height: height)
      let regions: [CGRect]
      if masked {
        regions = try edge == originalEdge ? sourceRegions : reveals.map { try geometry.pixels($0, inset: 2) }
        if edge != originalEdge { try geometry.validateRegions(regions) }
      } else {
        regions = []
      }
      let frame: Frame? = try autoreleasepool {
        let base: CGImage
        if masked {
          base = try edge == originalEdge ? protected :
            maskedWindow(protected, geometry: geometry, regions: regions)
        } else {
          // Even at native size, convert display profiles before ImageIO can embed iCCP.
          base = try sRGBWindow(protected, geometry: geometry)
        }
        let safe = numbered ? try numberedWindow(base, geometry: geometry, boxes: regions) : base
        try validate()
        guard let png = try FrameStorage.png(safe, maxBytes: maxBytes) else { return nil }
        let frameRegions = masked ? regions : [CGRect(x: 0, y: 0, width: width, height: height)]
        return Frame(
          window: window, bounds: bounds, captured: start, png: png, width: width, height: height,
          regions: frameRegions, thumbnail: thumbnail ? ObservationThumbnail(base) : nil,
          lifetime: lifetime)
      }
      try validate()
      if let frame { return frame }
      edge = edge * 3 / 4
    }
    throw Refusal.unavailable
  }
}

func hasContent(_ image: CGImage) -> Bool {
  guard FrameStorage.fits(image),
    let context = CGContext(
      data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 128,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
    let data = context.data?.assumingMemoryBound(to: UInt8.self)
  else { return false }
  context.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32))
  return stride(from: 0, to: 4096, by: 4).contains { i in
    data[i + 3] != 0 && (data[i] > 2 || data[i + 1] > 2 || data[i + 2] > 2)
  }
}

// A timeout releases the work lane, never the slot of a still-running
// system capture. Its eventual completion cannot be consumed by another call.
final class CaptureGate {
  static let shared = CaptureGate()
  static let limit: Double = 3
  private let slot = DispatchSemaphore(value: 1)
  private final class ResultBox {
    var result: Result<Frame, Error>?
    let done = DispatchSemaphore(value: 0)
  }

  func run(
    timeout: Double = CaptureGate.limit, deadline: DispatchTime = .distantFuture,
    check: @escaping () throws -> Void,
    work: @escaping () async throws -> Frame
  ) throws -> Frame {
    guard timeout.isFinite, timeout > 0 else { throw Refusal.unavailable }
    let end = min(deadline, DispatchTime.now() + min(timeout, WindowScreenshotTarget.timeout))
    func validate() throws {
      try Task.checkCancellation()
      try check()
      try Task.checkCancellation()
      guard DispatchTime.now() < end else { throw CaptureTimeout() }
    }
    try validate()
    guard slot.wait(timeout: .now()) == .success else { throw CaptureBusy() }
    let box = ResultBox()
    let task = Task.detached { [slot, weak box] in
      defer {
        slot.signal()
        box?.done.signal()
      }
      do {
        try Task.checkCancellation()
        guard DispatchTime.now() < end else { throw CaptureTimeout() }
        let frame = try await work()
        // An SDK callback can succeed after its caller stopped waiting. Never
        // keep that frame in the mailbox or release the slot before it returns.
        try Task.checkCancellation()
        guard DispatchTime.now() < end else { throw CaptureTimeout() }
        box?.result = .success(frame)
      } catch {
        box?.result = .failure(error)
      }
    }
    defer { task.cancel() }
    while box.done.wait(timeout: min(end, .now() + .milliseconds(40))) != .success {
      try validate()
    }
    try validate()
    guard let result = box.result else { throw Refusal.unavailable }
    return try result.get()
  }
}

extension WindowRef {
  func captureBlocking(
    maxEdge: Int, policy: CaptureSource, numbered: Bool, thumbnail: Bool,
    maxBytes: Int = FrameStorage.maxPNGBytes, deadline: DispatchTime, check: @escaping () throws -> Void
  ) throws -> Frame {
    // The worker must observe the same cutoff even if the caller is still
    // inside a permission check and has not yet cancelled the detached task.
    let end = min(deadline, DispatchTime.now() + CaptureGate.limit)
    return try CaptureGate.shared.run(deadline: end, check: check) {
      try await self.capture(
        maxEdge: maxEdge, policy: policy, numbered: numbered, thumbnail: thumbnail, maxBytes: maxBytes
      ) {
        try Task.checkCancellation()
        try check()
        try Task.checkCancellation()
        guard DispatchTime.now() < end else { throw Refusal.unavailable }
      }
    }
  }
}

private func sRGBWindow(_ image: CGImage, geometry: FrameGeometry) throws -> CGImage {
  guard FrameStorage.fits(image), let stride = FrameStorage.rgbaStride(geometry.width),
    let space = CGColorSpace(name: CGColorSpace.sRGB),
    let canvas = CGContext(
      data: nil, width: geometry.width, height: geometry.height,
      bitsPerComponent: 8, bytesPerRow: stride, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { throw Refusal.unavailable }
  canvas.interpolationQuality = image.width == geometry.width && image.height == geometry.height ? .none : .low
  canvas.draw(image, in: CGRect(x: 0, y: 0, width: geometry.width, height: geometry.height))
  guard let scaled = canvas.makeImage() else { throw Refusal.unavailable }
  return scaled
}

func maskedWindow(_ image: CGImage, bounds: CGRect, reveal: CGRect) throws -> CGImage {
  let geometry = FrameGeometry(bounds: bounds, width: image.width, height: image.height)
  return try maskedWindow(image, geometry: geometry, regions: [geometry.pixels(reveal, inset: 2)])
}

private func maskedWindow(_ image: CGImage, geometry: FrameGeometry, regions: [CGRect]) throws
  -> CGImage
{
  guard !regions.isEmpty, FrameStorage.fits(image), let stride = FrameStorage.rgbaStride(geometry.width),
    let space = CGColorSpace(name: CGColorSpace.sRGB),
    let canvas = CGContext(
      data: nil, width: geometry.width, height: geometry.height,
      bitsPerComponent: 8, bytesPerRow: stride, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { throw Refusal.forbidden }
  let extent = CGRect(x: 0, y: 0, width: geometry.width, height: geometry.height)
  canvas.setFillColor(gray: 0.2, alpha: 1)
  canvas.fill(extent)
  canvas.clip(to: regions.map(geometry.drawing))
  canvas.interpolationQuality = .low
  canvas.draw(image, in: extent)
  guard let masked = canvas.makeImage() else { throw Refusal.unavailable }
  return masked
}
