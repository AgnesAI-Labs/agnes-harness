import AppKit
import CoreText
import ImageIO
import UniformTypeIdentifiers

// Bound the raster working set before requesting an image, then check the
// actual backing stride before even drawing the content probe.
enum FrameStorage {
  static let maxPNGBytes = 4 * 1024 * 1024

  static func rgbaStride(_ width: Int) -> Int? {
    guard (1...1456).contains(width) else { return nil }
    return (width * 4 + 63) & ~63
  }

  static func fits(width: Int, height: Int, bitsPerPixel: Int, bytesPerRow: Int) -> Bool {
    guard (8...1456).contains(width), (8...1456).contains(height),
      bitsPerPixel > 0, let stride = rgbaStride(width) else { return false }
    let (bits, overflow) = width.multipliedReportingOverflow(by: bitsPerPixel)
    guard !overflow, bytesPerRow > (bits - 1) / 8 else { return false }
    // Reserve the masked source, two canvases and snapshots (resize and
    // numbers), a PNG buffer, thumbnail copies and the content probe.
    // Only the source stride is unbounded. Divide before multiplying it.
    let raster = stride * height
    let copies = 5 * raster + max(raster, maxPNGBytes) + 4 * 320 * 320 * 4 + 32 * 32 * 4
    return bytesPerRow <= (64 * 1024 * 1024 - copies) / height
  }

  static func fits(_ image: CGImage) -> Bool {
    fits(width: image.width, height: image.height,
      bitsPerPixel: image.bitsPerPixel, bytesPerRow: image.bytesPerRow)
  }
}

// ImageIO can produce a PNG larger than the raster. Stop accumulating bytes
// as soon as the encoded limit is crossed, without allocating a second copy
// to clear an oversized result. Only a size overflow permits a smaller retry.
private final class PNGBuffer {
  let limit: Int
  var data = Data()
  var overflow = false

  init(_ limit: Int) {
    self.limit = limit
    data.reserveCapacity(limit)
  }

  func append(_ bytes: UnsafeRawBufferPointer) {
    guard !overflow, bytes.count <= limit - data.count else {
      overflow = true
      return
    }
    data.append(contentsOf: bytes)
  }
}

extension FrameStorage {
  static func png(_ image: CGImage, maxBytes: Int) throws -> Data? {
    guard (1...maxPNGBytes).contains(maxBytes), fits(image) else { throw Refusal.unavailable }
    let output = PNGBuffer(maxBytes)
    var callbacks = CGDataConsumerCallbacks(putBytes: { info, bytes, size in
      guard let info else { return 0 }
      let buffer = Unmanaged<PNGBuffer>.fromOpaque(info).takeUnretainedValue()
      buffer.append(UnsafeRawBufferPointer(start: bytes, count: size))
      return size
    }, releaseConsumer: nil)
    guard let consumer = CGDataConsumer(info: Unmanaged.passUnretained(output).toOpaque(), cbks: &callbacks),
      let destination = CGImageDestinationCreateWithDataConsumer(
        consumer, UTType.png.identifier as CFString, 1, nil)
    else { throw Refusal.unavailable }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw Refusal.unavailable }
    if output.overflow { return nil }
    guard !output.data.isEmpty else { throw Refusal.unavailable }
    return output.data
  }
}

// Freeze the filter values before awaiting the system callback. A scale
// change can leave the requested integer image dimensions unchanged.
struct CaptureSurface: Equatable {
  let window: CGWindowID
  let bounds, content: CGRect
  let scale: CGFloat

  func geometry(maxEdge: Int) throws -> FrameGeometry {
    guard window != kCGNullWindowID, (8...1456).contains(maxEdge),
      bounds.isFiniteRect, !bounds.isEmpty, content.isFiniteRect, content.size == bounds.size,
      scale.isFinite, scale > 0 else { throw Refusal.unavailable }
    let factor = min(scale, CGFloat(maxEdge) / max(bounds.width, bounds.height))
    guard let width = Int(exactly: floor(bounds.width * factor)),
      let height = Int(exactly: floor(bounds.height * factor)) else { throw Refusal.unavailable }
    let result = FrameGeometry(bounds: bounds, width: width, height: height)
    guard result.validSource, let stride = FrameStorage.rgbaStride(width),
      FrameStorage.fits(width: width, height: height, bitsPerPixel: 32, bytesPerRow: stride)
    else { throw Refusal.unavailable }
    return result
  }

  func verify(_ current: Self, geometry: FrameGeometry, width: Int, height: Int) throws {
    guard current == self, geometry.bounds == bounds,
      geometry.width == width, geometry.height == height else { throw Refusal.stale }
  }
}

struct FrameGeometry {
  let bounds: CGRect
  let width, height: Int

  // Both source axes are rounded down from one point-to-pixel scale.
  // Validate before any subsequent PNG resizing introduces another rounding.
  var validSource: Bool {
    guard bounds.isFiniteRect, !bounds.isEmpty, bounds.maxX.isFinite, bounds.maxY.isFinite,
      (8...1456).contains(width), (8...1456).contains(height)
    else { return false }
    let sx = CGFloat(width) / bounds.width
    let sy = CGFloat(height) / bounds.height
    return sx.isFinite && sy.isFinite
      && max(sx, sy) < min(CGFloat(width + 1) / bounds.width, CGFloat(height + 1) / bounds.height)
  }

  func validateRegions(_ boxes: [CGRect]) throws {
    let extent = CGRect(x: 0, y: 0, width: width, height: height)
    guard !boxes.isEmpty else { throw Refusal.forbidden }
    for (index, box) in boxes.enumerated() {
      guard box.isFiniteRect, !box.isEmpty, extent.contains(box), box.integral == box,
        !boxes[..<index].contains(where: { $0.intersects(box) })
      else { throw Refusal.ambiguous }
    }
  }

  // AX and output coordinates start at the top left. Use the actual integer
  // dimensions on both axes, including after downsampling on a Retina display.
  func pixels(_ rect: CGRect, inset: CGFloat = 0) throws -> CGRect {
    guard bounds.isFiniteRect, !bounds.isEmpty, rect.isFiniteRect, !rect.isEmpty,
      bounds.contains(rect), (1...1456).contains(width), (1...1456).contains(height),
      inset.isFinite, inset >= 0, inset.rounded() == inset
    else { throw Refusal.forbidden }
    let sx = CGFloat(width) / bounds.width
    let sy = CGFloat(height) / bounds.height
    let x = ceil((rect.minX - bounds.minX) * sx) + inset
    let y = ceil((rect.minY - bounds.minY) * sy) + inset
    let right = floor((rect.maxX - bounds.minX) * sx) - inset
    let bottom = floor((rect.maxY - bounds.minY) * sy) - inset
    guard x >= 0, y >= 0, right <= CGFloat(width), bottom <= CGFloat(height),
      right > x, bottom > y else { throw Refusal.unavailable }
    return CGRect(x: x, y: y, width: right - x, height: bottom - y)
  }

  func drawing(_ rect: CGRect) -> CGRect {
    CGRect(x: rect.minX, y: CGFloat(height) - rect.maxY, width: rect.width, height: rect.height)
  }
}

struct FrameBinding {
  let id = ref()
  let window: CGWindowID
  let geometry: FrameGeometry
  let regions: [CGRect]
  let focus: Focus?
  let thumbnail: ObservationThumbnail?
  // Local only. Do not publish AX references for a vision-only frame.
  var inspection: PixelInspection? = nil
  struct Focus {
    let id = ref()
    let element: AXUIElement
  }

  static func verifiedFocus(
    _ identity: WindowIdentity, _ context: AXContext,
    _ inspected: PixelInspection
  ) -> Focus? {
    let target = identity.window
    guard context.window == target.ax, let focus = context.focus,
      (try? context.check(target)) != nil,
      NSRunningApplication(processIdentifier: target.owner.pid)?.isActive == true,
      focus.same(kAXWindowAttribute, target.ax),
      focus.read(kAXFocusedAttribute) as? Bool == true,
      let index = inspected.controls.firstIndex(where: { CFEqual($0.node, focus) }),
      inspected.regions.contains(where: { $0.index == index }),
      [kAXTextFieldRole, kAXTextAreaRole].contains(inspected.facts[index].role),
      ElementState(inspected.controls[index]).text?.purpose != nil
    else { return nil }
    return Focus(element: focus)
  }
}

// Draw opaque numbers only on the model copy. A small or clipped label
// invalidates fusion instead of shifting the number to a different control.
func numberedWindow(_ image: CGImage, geometry: FrameGeometry, boxes: [CGRect]) throws -> CGImage {
  guard image.width == geometry.width, image.height == geometry.height, boxes.count <= 200,
    FrameStorage.fits(image), let stride = FrameStorage.rgbaStride(image.width)
  else { throw Refusal.unavailable }
  try geometry.validateRegions(boxes)
  guard
    let canvas = CGContext(
      data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: stride,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { throw Refusal.unavailable }
  canvas.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
  let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 10, nil)
  for (offset, box) in boxes.enumerated() {
    let label = NSAttributedString(
      string: String(offset + 1),
      attributes: [
        .font: font, .foregroundColor: CGColor(gray: 1, alpha: 1),
      ])
    let line = CTLineCreateWithAttributedString(label)
    let width = ceil(CTLineGetTypographicBounds(line, nil, nil, nil)) + 4
    guard box.width >= width, box.height >= 12 else { throw Refusal.ambiguous }
    let tag = geometry.drawing(CGRect(x: box.maxX - width, y: box.minY, width: width, height: 12))
    canvas.setFillColor(red: 0, green: 0.2, blue: 0.7, alpha: 1)
    canvas.fill(tag)
    canvas.textPosition = CGPoint(x: tag.minX + 2, y: tag.minY + 2)
    CTLineDraw(line, canvas)
  }
  guard let numbered = canvas.makeImage() else { throw Refusal.unavailable }
  return numbered
}

extension WindowLayer {
  static func canCapture(_ layers: [Self], pid: pid_t, bounds: CGRect, id: CGWindowID,
    space: WindowSpace, stageManager: Bool) -> Bool
  {
    // Occlusion affects pointer hit testing, not an independent window filter.
    space.displayed(onScreen: true, stageManager: stageManager)
      && visibility(layers, pid: pid, bounds: bounds, id: id) != .unknown
  }
}

extension WindowIdentity {
  var screenCurrent: Bool {
    guard let screenID, catalogID == screenID,
      window.binding.number == nil || window.binding.number == screenID,
      let pointerDisplay, pointerDisplay == PointerDisplay(rect),
      let app = try? window.owner.validate(), !app.isHidden,
      let layers = try? WindowLayer.current(includingOffscreenFor: window.owner.pid)
    else { return false }
    return WindowLayer.canCapture(layers, pid: window.owner.pid, bounds: rect, id: screenID,
      space: WindowSpace.read(screenID), stageManager: WindowSpace.stageManager)
  }

  // A full-window desktop capture may target a window that is ordered out or
  // on another Space. Bind only the owner, exact CG number, geometry and
  // normal layer; this never grants pointer/input access on its own.
  var captureCurrent: Bool {
    guard let id = catalogID ?? screenID ?? window.binding.number, id != kCGNullWindowID,
      let app = try? window.owner.validate(),
      let records = try? WindowLayer.catalog(pid: window.owner.pid)
    else { return false }
    let matches = records.filter { $0.0.id == id }
    guard matches.count == 1, let layer = matches.first?.0,
      layer.pid == window.owner.pid, layer.layer == 0, layer.alpha == 1,
      layer.bounds == rect, !PixelControl.sensitive(matches.first?.1 ?? ""),
      app.processIdentifier == window.owner.pid
    else { return false }
    return true
  }
}

// One short-lived, unnumbered derivative of the masked frame. It can only
// travel on the private evidence read for the same live observation.
final class ObservationThumbnail {
  private let lock = NSLock()
  private var bytes: Data?
  let width, height: Int
  let deadline = ContinuousClock.now + .seconds(5)

  init?(_ masked: CGImage) {
    guard FrameStorage.fits(masked) else { return nil }
    let scale = min(1, 320.0 / Double(max(masked.width, masked.height)))
    width = max(1, Int(Double(masked.width) * scale))
    height = max(1, Int(Double(masked.height) * scale))
    guard let stride = FrameStorage.rgbaStride(width),
      let canvas = CGContext(
        data: nil, width: width, height: height,
        bitsPerComponent: 8, bytesPerRow: stride, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    canvas.draw(masked, in: CGRect(x: 0, y: 0, width: width, height: height))
    guard let image = canvas.makeImage() else { return nil }
    guard let png = try? FrameStorage.png(image, maxBytes: 320 * 320 * 4) else { return nil }
    bytes = png
    DispatchQueue.global().asyncAfter(deadline: .now() + 5) { [weak self] in
      self?.lock.withLock { self?.bytes = nil }
    }
  }

  func take() throws -> Data {
    try lock.withLock {
      defer { bytes = nil }
      guard .now < deadline, let bytes else { throw Refusal.stale }
      return bytes
    }
  }
}
