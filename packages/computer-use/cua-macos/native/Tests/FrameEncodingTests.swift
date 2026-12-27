import AppKit
import XCTest

@testable import CUAFeatures

// Synthetic RGB noise exercises actual PNG compression without a screen or an AX session.
final class FrameEncodingTests: XCTestCase {
  private func image(_ width: Int, _ height: Int, hidden: UInt32? = nil) throws -> CGImage {
    let canvas = try XCTUnwrap(
      CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 4 * width,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    let pixels = try XCTUnwrap(canvas.data?.assumingMemoryBound(to: UInt32.self))
    var seed: UInt32 = 0x965131
    for i in 0..<(width * height) {
      seed ^= seed << 13
      seed ^= seed >> 17
      seed ^= seed << 5
      pixels[i] = seed | 0xff00_0000
      if let hidden, i % width < 40 { pixels[i] = hidden }
    }
    return try XCTUnwrap(canvas.makeImage())
  }

  func testOversizedPNGUsesFinalGeometryForMaskedPixelCenters() throws {
    let original = try image(1456, 1456)
    for scale in [1, 2] {
      let bounds = CGRect(x: -1600, y: -100, width: 1456 / scale, height: 1456 / scale)
      let started = ContinuousClock.now
      let frame = try Frame.encode(
        original, window: 71, bounds: bounds, captured: started, reveals: [bounds],
        numbered: false, thumbnail: false, check: {})
      let decoded = try XCTUnwrap(NSBitmapImageRep(data: frame.png))
      XCTAssertLessThanOrEqual(frame.png.count, 4 * 1024 * 1024)
      XCTAssertEqual([decoded.pixelsWide, decoded.pixelsHigh], [1092, 1092])
      XCTAssertEqual([frame.width, frame.height], [decoded.pixelsWide, decoded.pixelsHigh])
      XCTAssertEqual(frame.window, 71)
      XCTAssertEqual(frame.captured, started)
      XCTAssertNil(frame.thumbnail)
      let small = try Frame.encode(
        original, window: 71, bounds: bounds, captured: .now, reveals: [bounds],
        numbered: false, thumbnail: false, maxBytes: 128 * 1024, check: {})
      XCTAssertLessThanOrEqual(small.png.count, 128 * 1024)
      let reduced = try XCTUnwrap(NSBitmapImageRep(data: small.png))
      XCTAssertEqual([reduced.pixelsWide, reduced.pixelsHigh], [small.width, small.height])
      let geometry = FrameGeometry(bounds: bounds, width: frame.width, height: frame.height)
      XCTAssertEqual(frame.regions, [CGRect(x: 2, y: 2, width: 1088, height: 1088)])
      func point(_ x: Int, _ y: Int) throws -> CGPoint {
        try geometry.pointer(x, y, pixel: true, revealed: frame.regions)
      }
      for (x, y) in [(2, 2), (545, 546), (1089, 1089)] {
        let mapped = try point(x, y)
        XCTAssertEqual(mapped.x, bounds.minX + (CGFloat(x) + 0.5) * bounds.width / 1092, accuracy: 1e-9)
        XCTAssertEqual(mapped.y, bounds.minY + (CGFloat(y) + 0.5) * bounds.height / 1092, accuracy: 1e-9)
      }
      for (x, y) in [(1, 2), (1090, 2), (2, 1090), (-1, 2), (1092, 2), (2, 1092), (1453, 1453)] {
        XCTAssertThrowsError(try point(x, y))
      }
      let mask = try XCTUnwrap(decoded.colorAt(x: 1, y: 2)?.usingColorSpace(.deviceRGB))
      XCTAssertEqual(mask.redComponent, mask.greenComponent, accuracy: 0.01)
      XCTAssertEqual(mask.blueComponent, mask.greenComponent, accuracy: 0.01)
      XCTAssertEqual(mask.alphaComponent, 1)
    }
  }

  func testFullWindowEncodingKeepsCompleteFrameWithoutMasking() throws {
    let bounds = CGRect(x: -10, y: 20, width: 400, height: 240)
    let p3 = try XCTUnwrap(CGColorSpace(name: CGColorSpace.displayP3))
    let original = try XCTUnwrap(image(400, 240).copy(colorSpace: p3))
    let frame = try Frame.encode(
      original, window: 75, bounds: bounds, captured: .now, reveals: [], numbered: false,
      thumbnail: false, maxBytes: FrameStorage.maxPNGBytes, masked: false, check: {})
    let decoded = try XCTUnwrap(NSBitmapImageRep(data: frame.png))
    XCTAssertEqual([decoded.pixelsWide, decoded.pixelsHigh], [400, 240])
    XCTAssertEqual(decoded.cgImage?.colorSpace?.name, CGColorSpace.sRGB)
    var offset = 8
    while offset + 12 <= frame.png.count {
      let size = frame.png[offset..<(offset + 4)].reduce(0) { $0 * 256 + Int($1) }
      XCTAssertNotEqual(String(decoding: frame.png[(offset + 4)..<(offset + 8)], as: UTF8.self), "iCCP")
      offset += 12 + size
    }
    XCTAssertEqual(frame.regions, [CGRect(x: 0, y: 0, width: 400, height: 240)])
  }

  func testReducedFrameAndThumbnailIgnoreChangesOutsideTheReveal() throws {
    let bounds = CGRect(x: 0, y: 0, width: 400, height: 240)
    let reveal = CGRect(x: 40, y: 0, width: 360, height: 240)
    func encode(_ hidden: UInt32) throws -> Frame {
      try Frame.encode(image(400, 240, hidden: hidden), window: 74, bounds: bounds,
        captured: .now, reveals: [reveal], numbered: false, thumbnail: true,
        maxBytes: 32 * 1024, check: {})
    }
    let a = try encode(0xff00_00ff)
    let b = try encode(0xffff_0000)
    XCTAssertLessThan(a.width, 400)
    XCTAssertEqual(a.regions, b.regions)
    XCTAssertEqual(a.png, b.png)
    let first = try XCTUnwrap(a.thumbnail)
    let second = try XCTUnwrap(b.thumbnail)
    XCTAssertEqual(try first.take(), try second.take())
    XCTAssertThrowsError(try first.take())
  }

  func testRepeatedReductionRebuildsNumberedRegionsFromOriginal() throws {
    for (w, h) in [(201, 151), (151, 201)] {
      let original = try image(w, h)
      let bounds = CGRect(x: -73, y: 48, width: w, height: h)
      let boxes = [
        CGRect(x: -68, y: 53, width: w - 10, height: 60),
        CGRect(x: -68, y: 123, width: w - 10, height: h - 80),
      ]
      func encode(_ limit: Int) throws -> Frame {
        try Frame.encode(
          original, window: 72, bounds: bounds, captured: .now, reveals: boxes,
          numbered: true, thumbnail: false, maxBytes: limit, check: {})
      }
      let first = try encode(4 * 1024 * 1024)
      XCTAssertEqual([first.width, first.height], [w, h])
      XCTAssertEqual(try encode(first.png.count).width, w)
      let oneOver = try encode(first.png.count - 1)
      XCTAssertLessThan(oneOver.width, w)
      XCTAssertLessThan(oneOver.png.count, first.png.count)
      let limit = first.png.count * 2 / 5
      let reduced = try encode(limit)
      XCTAssertLessThanOrEqual(reduced.png.count, limit)
      XCTAssertEqual([reduced.width, reduced.height], w > h ? [112, 84] : [84, 112])
      let geometry = FrameGeometry(bounds: bounds, width: reduced.width, height: reduced.height)
      XCTAssertEqual(reduced.regions, try boxes.map { try geometry.pixels($0, inset: 2) })
      let decoded = try XCTUnwrap(NSBitmapImageRep(data: reduced.png))
      for (index, box) in reduced.regions.enumerated() {
        let x = Int(box.maxX) - 1
        let y = Int(box.minY)
        let point = try geometry.pointer(x, y, pixel: true, revealed: reduced.regions)
        XCTAssertTrue(boxes[index].contains(point))
        XCTAssertEqual(
          point.x, bounds.minX + (CGFloat(x) + 0.5) * bounds.width / CGFloat(decoded.pixelsWide),
          accuracy: 1e-9)
        XCTAssertEqual(
          point.y, bounds.minY + (CGFloat(y) + 0.5) * bounds.height / CGFloat(decoded.pixelsHigh),
          accuracy: 1e-9)
        XCTAssertThrowsError(try geometry.pointer(x + 1, y, pixel: true, revealed: reduced.regions))
        XCTAssertThrowsError(try geometry.pointer(x, y, pixel: true, revealed: [box, box]))
        let tag = try XCTUnwrap(
          decoded.colorAt(x: Int(box.maxX) - 2, y: Int(box.minY) + 1)?.usingColorSpace(.deviceRGB))
        XCTAssertGreaterThan(tag.blueComponent, tag.redComponent + 0.3)
      }
      let baseline = try PixelBaseline(
        observation: "obs", frame: reduced)
      XCTAssertThrowsError(try baseline.compare(first))
      XCTAssertEqual(try baseline.compare(reduced), baseline.digest)
    }
  }

  func testRejectsInvalidatedOrUnusableRetry() throws {
    let bounds = CGRect(x: 0, y: 0, width: 100, height: 80)
    let original = try image(100, 80)
    func attempt(_ box: CGRect, numbered: Bool, check: () throws -> Void = {}) throws -> Frame {
      try Frame.encode(
        original, window: 73, bounds: bounds, captured: .now, reveals: [box],
        numbered: numbered, thumbnail: false, maxBytes: 64, check: check)
    }
    XCTAssertThrowsError(try attempt(bounds, numbered: false))
    XCTAssertThrowsError(try attempt(CGRect(x: 0, y: 0, width: 60, height: 16), numbered: true)) {
      XCTAssertEqual($0 as? Refusal, .ambiguous)
    }
    XCTAssertThrowsError(try attempt(bounds.offsetBy(dx: -1, dy: 0), numbered: false)) {
      XCTAssertEqual($0 as? Refusal, .forbidden)
    }
    XCTAssertThrowsError(
      try Frame.encode(
        original, window: 73, bounds: bounds, captured: .now - .seconds(3), reveals: [bounds],
        numbered: false, thumbnail: false, check: {})
    ) { XCTAssertEqual($0 as? Refusal, .stale) }
    XCTAssertThrowsError(
      try Frame.encode(
        image(100, 7), window: 73, bounds: bounds, captured: .now, reveals: [bounds],
        numbered: false, thumbnail: false, check: {})
    ) { XCTAssertEqual($0 as? Refusal, .unavailable) }
    var allowed = true
    XCTAssertThrowsError(try attempt(bounds, numbered: false) {
      guard allowed else { throw Refusal.stale }
      allowed = false
    }) { XCTAssertEqual($0 as? Refusal, .stale) }
  }
}
