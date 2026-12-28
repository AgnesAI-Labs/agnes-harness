import ApplicationServices
import CoreGraphics
import os
import XCTest

@testable import CUAFeatures

final class FrameTests: XCTestCase {
  func testBlackFrameRejected() throws {
    let context = try XCTUnwrap(
      CGContext(
        data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 128,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    context.setFillColor(gray: 0, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: 32, height: 32))
    XCTAssertFalse(hasContent(try XCTUnwrap(context.makeImage())))
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(CGRect(x: 2, y: 2, width: 8, height: 8))
    let image = try XCTUnwrap(context.makeImage())
    XCTAssertTrue(hasContent(image))
    let bounds = CGRect(x: -12, y: 4, width: 32, height: 32)
    func encode(_ rect: CGRect, _ id: CGWindowID, _ boxes: [CGRect]) throws -> Frame {
      try Frame.encode(image, window: id, bounds: rect, captured: .now, reveals: boxes,
        numbered: false, thumbnail: false, check: {})
    }
    XCTAssertNoThrow(try encode(bounds, 7, [bounds]))
    XCTAssertThrowsError(try encode(bounds, kCGNullWindowID, [bounds]))
    XCTAssertThrowsError(try encode(bounds, 7, [bounds, bounds]))
    let stretched = CGRect(x: -12, y: 4, width: 64, height: 32)
    XCTAssertThrowsError(try encode(stretched, 7, [stretched]))
    XCTAssertThrowsError(try Frame.encode(
      image, window: 7, bounds: bounds, captured: .now + .seconds(1), reveals: [bounds],
      numbered: false, thumbnail: false, check: {})) { XCTAssertEqual($0 as? Refusal, .stale) }
  }

  func testPaddedCaptureMustFitAlongsideItsMaskedCopiesBeforeDrawing() throws {
    func fits(_ row: Int, width: Int = 1024, height: Int = 1024, bits: Int = 32) -> Bool {
      FrameStorage.fits(width: width, height: height, bitsPerPixel: bits, bytesPerRow: row)
    }
    // The 1024-square workspace leaves exactly 39,356 bytes per source row.
    XCTAssertTrue(fits(39356))
    XCTAssertFalse(fits(39357))
    XCTAssertTrue(fits(4096))
    XCTAssertFalse(fits(4095))
    XCTAssertFalse(fits(4096, bits: 64))
    for invalid in [Int.min, -1, 0, Int.max] {
      XCTAssertFalse(fits(invalid))
      XCTAssertFalse(fits(4096, width: invalid))
      XCTAssertFalse(fits(4096, height: invalid))
      XCTAssertFalse(fits(4096, bits: invalid))
    }
    let edge = 1456
    let bounds = CGRect(x: 0, y: 0, width: edge, height: edge)
    func image(stride: Int) throws -> CGImage {
      let bytes = Data(repeating: 255, count: stride * edge)
      let provider = try XCTUnwrap(CGDataProvider(data: bytes as CFData))
      return try XCTUnwrap(CGImage(width: edge, height: edge, bitsPerComponent: 8, bitsPerPixel: 32,
        bytesPerRow: stride, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
        provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
    }
    XCTAssertTrue(hasContent(try image(stride: 6144)))
    let padded = try image(stride: 12288)
    XCTAssertEqual(padded.bytesPerRow, 12288)
    XCTAssertFalse(hasContent(padded))
    XCTAssertThrowsError(try Frame.encode(
      padded, window: 7, bounds: bounds, captured: .now, reveals: [bounds],
      numbered: true, thumbnail: true, check: {})) { XCTAssertEqual($0 as? Refusal, .unavailable) }
  }
}

extension FrameTests {
  func testPixelAccessCannotBeGrantedByTheCaller() {
    let params: Object = ["appHandle": "a", "windowId": "w"]
    XCTAssertNoThrow(try signedCall("screenshot", params))
    for field in ["scopes", "readPixels", "publishModel", "historyScreenshots", "imageByteLimit",
      "screenshotReserve", "pixelBudget", "captureKind"] {
      XCTAssertThrowsError(try signedCall("screenshot", params.merging([field: true]) { $1 }))
    }
    XCTAssertThrowsError(try PixelAccess(authorizedDesktop: false, ownedSample: false))
    let budget = PixelBudget()
    let start = ContinuousClock.now
    for _ in 0..<120 { XCTAssertNoThrow(try budget.reserve(now: start)) }
    XCTAssertThrowsError(try budget.reserve(now: start + .seconds(3599))) {
      XCTAssertEqual(DiagnosticSession.failureCode($0), "CAPTURE_LIMIT")
    }
    XCTAssertNoThrow(try budget.reserve(now: start + .seconds(3600)))

    // Giving the same device budget to a second session must not fork the counter.
    let secondSession = budget
    for _ in 0..<119 { XCTAssertNoThrow(try secondSession.reserve(now: start + .seconds(3601))) }
    XCTAssertThrowsError(try budget.reserve(now: start + .seconds(3602)))
    XCTAssertNoThrow(try budget.reserve(now: start + .seconds(7200)))
    XCTAssertThrowsError(try secondSession.reserve(now: start + .seconds(7200)))
  }

  func testPixelWaitSharesOneRollingBudgetWithExplicitCaptures() throws {
    let call = try signedCall("wait", [
      "appHandle": "a", "windowId": "w", "after": "base", "condition": "stable",
      "source": "pixels", "quietMs": 80, "timeoutMs": 300,
    ])
    let wait = try WindowWait(call.params)
    let budget = PixelBudget()
    let bounds = CGRect(x: 0, y: 0, width: 32, height: 32)
    var now = ContinuousClock.now
    var reads = 0
    func read(_ window: CGWindowID = 7, value: UInt8 = 1) -> Frame {
      reads += 1
      return Frame(window: window, bounds: bounds, captured: now, png: Data([value]),
        width: 32, height: 32, regions: [bounds], thumbnail: nil)
    }
    let frame = try budget.capture(.screenshot, check: {}) { read() }
    let pixels = try PixelBaseline(observation: wait.after, frame: frame)
    // Delivery, a comparison baseline and repeated reads of one authorized
    // frame do not acquire another frame. Identical new samples do.
    for _ in 0..<3 {
      XCTAssertEqual(frame.result(wait.binding)["windowId"] as? String, "w")
      XCTAssertEqual(try pixels.compare(frame), pixels.digest)
    }
    func sample() throws -> Object {
      try wait.run(baseline: pixels.digest, check: {}, now: { now },
        pause: { now += .milliseconds($0) }) { validate in
        let next = try budget.capture(.wait, check: validate) { read() }
        return try pixels.compare(next)
      }
    }
    for _ in 0..<39 { XCTAssertEqual(try sample()["matched"] as? Bool, true) }
    // A different session brings its own authorized baseline and window.
    // A change on its first sample leaves just one sample for the original wait.
    let other = try signedCall("wait", [
      "appHandle": "b", "windowId": "next", "after": "second", "condition": "pixels",
      "timeoutMs": 300,
    ], lease: "other")
    let change = try WindowWait(other.params)
    let second = try budget.capture(.screenshot, check: {}) { read(8) }
    let baseline = try PixelBaseline(observation: change.after, frame: second)
    let result = try change.run(baseline: baseline.digest, check: {}, now: { now },
      pause: { now += .milliseconds($0) }) { validate in
      try baseline.compare(budget.capture(.wait, check: validate) { read(8, value: 2) })
    }
    XCTAssertEqual(result["matched"] as? Bool, true)
    XCTAssertEqual(reads, 81)
    XCTAssertThrowsError(try sample()) { XCTAssertTrue($0 is CaptureLimit) }
    XCTAssertEqual(reads, 82)
    for _ in 0..<38 { _ = try budget.capture(.screenshot, check: {}) { read() } }
    XCTAssertThrowsError(try budget.capture(.screenshot, check: {}) { read() })
    XCTAssertEqual(reads, 120)

    // Independent expiry. A screenshot leaving the window does not free
    // another wait sample, and denied attempts do not move either cutoff.
    let strict = PixelBudget(screenshotReserve: 119)
    try strict.reserve(.screenshot, now: now)
    try strict.reserve(.wait, now: now + .seconds(1))
    for _ in 0..<118 { try strict.reserve(.screenshot, now: now + .seconds(2)) }
    XCTAssertThrowsError(try strict.reserve(.screenshot, now: now + .seconds(3599)))
    XCTAssertThrowsError(try strict.reserve(.wait, now: now + .seconds(3600)))
    try strict.reserve(.screenshot, now: now + .seconds(3600))
    try strict.reserve(.wait, now: now + .seconds(3601))
    XCTAssertThrowsError(try strict.reserve(.screenshot, now: now + .seconds(3601)))
  }

  func testPixelReservationIsAtomicAcrossSessionsAndCancellation() throws {
    let budget = PixelBudget()
    let admitted = OSAllocatedUnfairLock(initialState: 0)
    DispatchQueue.concurrentPerform(iterations: 240) { i in
      do {
        try budget.capture(.wait, check: {
          if i.isMultiple(of: 2) { throw CancellationError() }
        }) {
          admitted.withLock { $0 += 1 }
        }
      } catch is CancellationError {
        XCTAssertTrue(i.isMultiple(of: 2))
      } catch {
        XCTAssertTrue(error is CaptureLimit)
      }
    }
    XCTAssertEqual(admitted.withLock { $0 }, 80)
    // An attempt that has reached the provider stays charged even if its
    // reply is discarded. A cancellation before admission costs nothing.
    var cancelled = false
    XCTAssertThrowsError(try budget.capture(.screenshot, check: {
      if cancelled { throw CancellationError() }
    }) { cancelled = true }) { XCTAssertTrue($0 is CancellationError) }
    DispatchQueue.concurrentPerform(iterations: 80) { _ in
      do {
        try budget.reserve()
        admitted.withLock { $0 += 1 }
      } catch { XCTAssertTrue(error is CaptureLimit) }
    }
    XCTAssertEqual(admitted.withLock { $0 }, 119)
  }

  func testVisibilityRequiresOneExactOwnerAndAnUnobstructedWindow() throws {
    let bounds = CGRect(x: -600, y: 10, width: 400, height: 300)
    let target = WindowLayer(id: 6, pid: 5, bounds: bounds, layer: 0, alpha: 1)
    let covered = WindowLayer(
      id: 7, pid: 5, bounds: bounds.insetBy(dx: 20, dy: 20), layer: 2, alpha: 0.1)
    let other = WindowLayer(
      id: 8, pid: 8, bounds: bounds.offsetBy(dx: 500, dy: 0), layer: 0, alpha: 1)
    func visible(_ layers: [WindowLayer], id: CGWindowID = 6) -> Bool {
      WindowLayer.visibility(layers, pid: 5, bounds: bounds, id: id) == .visible
    }
    XCTAssertTrue(visible([other, target, covered]))
    XCTAssertFalse(visible([covered, target]))
    let field = CGRect(x: -590, y: 12, width: 380, height: 16)
    func fieldVisibility(_ rect: CGRect, id: CGWindowID = 6) -> WindowLayer.Visibility {
      WindowLayer.visibility([covered, target], pid: 5, bounds: bounds, id: id, field: rect)
    }
    XCTAssertEqual(fieldVisibility(field), .visible)
    XCTAssertEqual(fieldVisibility(field.offsetBy(dx: 0, dy: 3)), .occluded)
    XCTAssertEqual(
      WindowLayer.visibility([covered, target], pid: 5, bounds: bounds, id: 6, field: field.offsetBy(dx: 0, dy: 3), ignoringSameOwner: true),
      .visible)
    let foreignCover = WindowLayer(id: 9, pid: 9, bounds: bounds.insetBy(dx: 20, dy: 20), layer: 2, alpha: 1)
    XCTAssertEqual(
      WindowLayer.visibility([foreignCover, target], pid: 5, bounds: bounds, id: 6, field: field.offsetBy(dx: 0, dy: 3), ignoringSameOwner: true),
      .occluded)
    XCTAssertEqual(fieldVisibility(field.offsetBy(dx: 0, dy: -3)), .unknown)
    XCTAssertEqual(fieldVisibility(.zero), .unknown)
    XCTAssertEqual(fieldVisibility(field, id: 7), .unknown)
    XCTAssertFalse(visible([target, target]))
    // A reused panel number must never hide a conflicting WindowServer row.
    let conflict = WindowLayer(id: 6, pid: 9, bounds: other.bounds, layer: 3, alpha: 1)
    XCTAssertFalse(visible([conflict, target]))
    XCTAssertFalse(visible([target], id: 7))
    XCTAssertFalse(visible([WindowLayer(id: 6, pid: 9, bounds: bounds, layer: 0, alpha: 1)]))
    XCTAssertFalse(visible([WindowLayer(id: 6, pid: 5, bounds: bounds, layer: 0, alpha: 0.9)]))
    XCTAssertFalse(visible([]))
    func capture(_ layers: [WindowLayer], current: Bool? = true, ordered: Bool? = true,
      stageManager: Bool = false) -> Bool
    {
      WindowLayer.canCapture(layers, pid: 5, bounds: bounds, id: 6,
        space: WindowSpace(current: current, orderedIn: ordered), stageManager: stageManager)
    }
    XCTAssertTrue(capture([target]))
    XCTAssertTrue(capture([covered, target]))
    let frame = Frame(window: 6, bounds: bounds, captured: .now, png: Data(),
      width: 400, height: 300, regions: [bounds], thumbnail: nil)
    XCTAssertNoThrow(try frame.checkDelivery(id: 6, bounds: bounds, current: capture([covered, target])))
    var changed = frame
    changed.verifyPrivacy = { throw Refusal.stale }
    XCTAssertThrowsError(try changed.checkDelivery(id: 6, bounds: bounds, current: true)) {
      XCTAssertEqual($0 as? Refusal, .stale)
    }
    XCTAssertThrowsError(try frame.checkDelivery(id: 7, bounds: bounds, current: true))
    XCTAssertThrowsError(try frame.checkDelivery(id: 6, bounds: other.bounds, current: true))
    XCTAssertThrowsError(try frame.checkDelivery(id: 6, bounds: bounds, current: capture([conflict, target])))
    XCTAssertThrowsError(try frame.checkDelivery(id: 6, bounds: bounds, current: true,
      now: frame.captured - .nanoseconds(1)))
    XCTAssertThrowsError(try frame.checkDelivery(id: 6, bounds: bounds, current: true,
      now: frame.captured + .seconds(3)))
    var desktop = frame
    desktop.lifetime = .seconds(8)
    XCTAssertNoThrow(try desktop.checkDelivery(id: 6, bounds: bounds, current: true,
      now: frame.captured + .seconds(4)))
    XCTAssertThrowsError(try desktop.checkDelivery(id: 6, bounds: bounds, current: true,
      now: frame.captured + .seconds(8)))
    for percent in [10, 50, 90, 100] {
      let overlay = WindowLayer(id: 9, pid: 10, bounds: CGRect(x: -600, y: 10,
        width: 4 * percent, height: 300), layer: 0, alpha: 1)
      XCTAssertTrue(capture([overlay, target]))
      XCTAssertFalse(visible([overlay, target]))
    }
    XCTAssertFalse(capture([conflict, target]))
    XCTAssertFalse(capture([other]))
    XCTAssertFalse(capture([target], current: nil))
    XCTAssertFalse(capture([target], current: false))
    XCTAssertFalse(capture([target], ordered: nil))
    XCTAssertFalse(capture([target], ordered: false))
    XCTAssertFalse(capture([target], stageManager: true))
    var parked = target
    parked.onScreen = false
    XCTAssertFalse(capture([parked]))
  }

  func testSensitiveOrIncompleteAXDoesNotAuthorizePixels() throws {
    let bounds = CGRect(x: 0, y: 0, width: 400, height: 300)
    let box = CGRect(x: 10, y: 50, width: 120, height: 20)
    let check = PixelControl(
      role: "AXCheckBox", subrole: nil, frame: box, label: "Wrap", value: "1")
    let root = PixelControl(
      role: "AXWindow", subrole: "AXStandardWindow", frame: bounds, label: "Editor", value: nil)
    let mask = try PixelControl.regions([root, check], in: bounds)
    XCTAssertTrue(box.contains(mask[0].rect))
    XCTAssertLessThan(mask[0].rect.width, box.width)
    XCTAssertThrowsError(try PixelControl.regions([root], in: bounds))
    let thumb = PixelControl(role: kAXValueIndicatorRole, subrole: nil, frame: box,
      label: "Level", value: "2", parent: 1)
    let slider = PixelControl(role: kAXSliderRole, subrole: nil, frame: box,
      label: "Level", value: "2")
    XCTAssertEqual(try PixelControl.regions([root, slider, thumb], in: bounds),
      try PixelControl.regions([root, slider], in: bounds))
    for role in [kAXGroupRole, kAXScrollAreaRole] {
      let sibling = PixelControl(role: role, subrole: nil, frame: box, label: "", value: nil)
      XCTAssertThrowsError(try PixelControl.regions([root, check, sibling], in: bounds))
    }
    XCTAssertThrowsError(try PixelControl.regions([root, thumb], in: bounds))
    XCTAssertThrowsError(try PixelControl.regions([root, check, thumb], in: bounds))
    var sensitive = thumb
    sensitive.metadata = ["Password"]
    XCTAssertThrowsError(try PixelControl.regions([root, slider, sensitive], in: bounds))
    for (role, subrole, label) in [
      ("AXTextField", "AXSecureTextField", ""), ("AXWebArea", nil, ""),
      ("AXUnknown", nil, ""), ("AXStaticText", nil, "验证码"), ("AXButton", nil, "Security code"),
      ("AXGroup", "AXSecureTextField", ""), ("AXSheet", nil, ""),
    ] {
      let node = PixelControl(role: role, subrole: subrole, frame: bounds, label: label, value: nil)
      XCTAssertThrowsError(try PixelControl.regions([root, check, node], in: bounds))
    }
  }
}

extension FrameTests {
  func testRestoreWaitsForDockAnimationButStopsOnLostControl() throws {
    var states: [Bool?] = [nil, true, false]
    try WindowOperation.awaitRestoration(
      check: {},
      minimized: {
        guard let value = states.removeFirst() else { throw Refusal.unavailable }
        return value
      }, pause: {})
    XCTAssertThrowsError(
      try WindowOperation.awaitRestoration(check: {}, minimized: { true }, pause: {}))
    XCTAssertThrowsError(
      try WindowOperation.awaitRestoration(
        check: { throw Refusal.stale },
        minimized: {
          XCTFail()
          return false
        }, pause: {}))
    XCTAssertThrowsError(
      try WindowOperation.awaitRestoration(
        check: {}, minimized: { throw AXPermissionDenied() }, pause: { XCTFail() }))
  }

  func testWindowActionDoesNotImplicitlyRestoreOrActivateAnotherWindow() throws {
    func operation(
      _ action: String, minimized: Bool = false, active: Bool = false,
      focused: Bool = false, current: Bool = true
    ) throws -> WindowOperation {
      try WindowOperation.resolve(
        action, minimized: minimized, active: active,
        focused: focused, onCurrentSpace: current)
    }
    XCTAssertEqual(try operation("show", minimized: true), .restore)
    XCTAssertEqual(try operation("activate", active: true), .raise)
    XCTAssertEqual(try operation("activate", focused: true), .activate)
    XCTAssertEqual(try operation("activate", active: true, focused: true), .satisfied)
    XCTAssertThrowsError(try operation("activate"))
    XCTAssertThrowsError(try operation("activate", minimized: true, active: true))
    XCTAssertThrowsError(try operation("activate", active: true, current: false))
    XCTAssertThrowsError(try operation("show", current: false))
    XCTAssertThrowsError(try operation("launch_app"))
  }
}

extension FrameTests {
  func testCaptureRejectsMovedReplacedOrRescaledSourcesBeforeDelivery() throws {
    let bounds = CGRect(x: -640, y: -100, width: 640, height: 480)
    let content = CGRect(origin: .zero, size: bounds.size)
    let source = CaptureSurface(window: 6, bounds: bounds, content: content, scale: 2)
    let peer = (id: CGWindowID(7), pid: pid_t(5))
    let original = (id: CGWindowID(6), pid: pid_t(5))
    let recycled = (id: CGWindowID(6), pid: pid_t(9))
    func select(_ rows: [(id: CGWindowID, pid: pid_t)]) throws -> CGWindowID {
      try CaptureSource.select(rows, id: 6, pid: 5) { ($0.id, $0.pid) }.id
    }
    XCTAssertEqual(try select([peer, original]), 6)
    XCTAssertThrowsError(try select([peer]))
    XCTAssertThrowsError(try select([recycled]))
    XCTAssertThrowsError(try select([original, original]))
    XCTAssertThrowsError(try select([original, recycled]))
    let geometry = try source.geometry(maxEdge: 511)
    XCTAssertEqual([geometry.width, geometry.height], [511, 383])
    XCTAssertNoThrow(try source.verify(source, geometry: geometry, width: 511, height: 383))
    XCTAssertThrowsError(try source.verify(source, geometry: geometry, width: 511, height: 382))
    for next in [
      CaptureSurface(window: 7, bounds: bounds, content: content, scale: 2),
      CaptureSurface(window: 6, bounds: bounds.offsetBy(dx: 1, dy: 0), content: content, scale: 2),
      CaptureSurface(window: 6, bounds: bounds, content: content.offsetBy(dx: 0, dy: 1), scale: 2),
      CaptureSurface(window: 6, bounds: bounds, content: content, scale: 1),
    ] {
      XCTAssertThrowsError(try source.verify(next, geometry: geometry, width: 511, height: 383))
    }
    for scale: CGFloat in [0, -1, .nan, .infinity, 0.001] {
      XCTAssertThrowsError(try CaptureSurface(window: 6, bounds: bounds, content: content,
        scale: scale).geometry(maxEdge: 511))
    }
    XCTAssertThrowsError(try CaptureSurface(window: 6, bounds: bounds,
      content: content.insetBy(dx: 1, dy: 0), scale: 2).geometry(maxEdge: 511))
  }

  func testScaledMarksAndMaskedTextOnSecondaryDisplay() throws {
    let window = CGRect(x: -1280, y: -100, width: 640, height: 480)
    func node(_ role: String, _ x: CGFloat, _ y: CGFloat, _ value: String?) -> PixelControl {
      PixelControl(
        role: role, subrole: nil, frame: CGRect(x: x, y: y, width: 120, height: 32),
        label: "Field", value: value)
    }
    let nodes = [
      PixelControl(
        role: "AXWindow", subrole: "AXStandardWindow", frame: window, label: "Lab", value: nil),
      node("AXCheckBox", -1270, -60, "0"), node("AXTextArea", -1270, -10, ""),
      node("AXTextField", -1270, 45, "Private"), node("AXSlider", -1270, 100, "3"),
    ]
    let regions = try PixelControl.regions(nodes, in: window)
    XCTAssertEqual(regions.map(\.index), [1, 2, 4])
    XCTAssertThrowsError(try PixelControl.regions(nodes + [nodes[1]], in: window))
    XCTAssertThrowsError(
      try PixelControl.regions(nodes + [node("AXTextArea", -1270, 170, "OTP")], in: window))
    for (width, height) in [(1280, 960), (640, 480), (511, 383)] {
      let geometry = FrameGeometry(bounds: window, width: width, height: height)
      let boxes = try regions.map { try geometry.pixels($0.rect, inset: 2) }
      XCTAssertEqual(boxes[0].minX, ceil(10 * CGFloat(width) / 640) + 2)
      XCTAssertEqual(boxes[0].minY, ceil(48 * CGFloat(height) / 480) + 2)
      XCTAssertEqual(geometry.drawing(boxes[0]).maxY, CGFloat(height) - boxes[0].minY)
      let canvas = try XCTUnwrap(
        CGContext(
          data: nil, width: width, height: height,
          bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
      let image = try XCTUnwrap(canvas.makeImage())
      let thumb = try XCTUnwrap(ObservationThumbnail(image))
      XCTAssertEqual(thumb.width, 320)
      XCTAssertFalse(try thumb.take().isEmpty)
      XCTAssertThrowsError(try thumb.take())
      if width < 640 {
        XCTAssertThrowsError(try numberedWindow(image, geometry: geometry, boxes: boxes))
        continue
      }
      let marked = try numberedWindow(image, geometry: geometry, boxes: boxes)
      XCTAssertTrue(hasContent(marked))
      XCTAssertFalse(hasContent(image))
      XCTAssertThrowsError(try numberedWindow(image, geometry: geometry, boxes: [.zero]))
      XCTAssertThrowsError(try numberedWindow(image, geometry: geometry, boxes: [boxes[1], boxes[1]]))
      XCTAssertThrowsError(try numberedWindow(image, geometry: geometry, boxes: [
        CGRect(x: -5, y: 0, width: 64, height: 32)
      ]))
      let wrong = FrameGeometry(bounds: window, width: width - 1, height: height)
      XCTAssertThrowsError(try numberedWindow(image, geometry: wrong, boxes: boxes))
      XCTAssertThrowsError(try geometry.pixels(window, inset: -1))
      XCTAssertThrowsError(try geometry.pixels(window, inset: 0.5))
      XCTAssertThrowsError(try geometry.pixels(window.offsetBy(dx: 0.5, dy: 0)))
    }
  }

  func testTimeoutQuarantinesOnlyCaptureAndCancellationStopsWait() throws {
    // The capture itself can finish on time while the final permission check runs late.
    let ready = Frame(window: 7, bounds: CGRect(x: 0, y: 0, width: 40, height: 40),
      captured: .now, png: Data([1]), width: 40, height: 40, regions: [], thumbnail: nil)
    let interrupted = expectation(description: "caller cancelled during validation")
    Task.detached {
      defer { interrupted.fulfill() }
      let completed = OSAllocatedUnfairLock(initialState: false)
      do {
        _ = try CaptureGate().run(check: {
          if completed.withLock({ $0 }) { withUnsafeCurrentTask { $0?.cancel() } }
        }) {
          completed.withLock { $0 = true }
          return ready
        }
        XCTFail("returned pixels after cancellation during validation")
      } catch { XCTAssertTrue(error is CancellationError) }
    }
    wait(for: [interrupted], timeout: 2)
    let cancelled = expectation(description: "cancelled admission checked")
    Task.detached {
      defer { cancelled.fulfill() }
      withUnsafeCurrentTask { $0?.cancel() }
      do {
        _ = try CaptureGate().run(check: {}) {
          XCTFail("cancelled caller started a detached capture")
          return ready
        }
        XCTFail("cancelled admission returned a frame")
      } catch { XCTAssertTrue(error is CancellationError) }
    }
    wait(for: [cancelled], timeout: 2)
    XCTAssertThrowsError(try CaptureGate().run(deadline: .now(), check: {}) {
      XCTFail("an expired frame deadline must override the capture allowance")
      return ready
    }) { XCTAssertTrue($0 is CaptureTimeout) }
    var firstCheck = true
    XCTAssertThrowsError(try CaptureGate().run(timeout: 0.05, check: {
      if firstCheck { Thread.sleep(forTimeInterval: 0.06) }
      firstCheck = false
    }) {
      XCTFail("expired preflight started a capture")
      return ready
    }) { XCTAssertTrue($0 is CaptureTimeout) }
    var checkingResult = false
    XCTAssertThrowsError(try CaptureGate().run(timeout: 0.1, check: {
      if checkingResult { Thread.sleep(forTimeInterval: 0.12) }
      checkingResult = true
    }) { ready }) { XCTAssertTrue($0 is CaptureTimeout) }
    let gate = CaptureGate()
    let (stream, release) = AsyncStream<Void>.makeStream()
    let finished = expectation(description: "late capture returned")
    defer { release.finish() }
    XCTAssertThrowsError(
      try gate.run(timeout: 0.15, check: {}) {
        await withCheckedContinuation { continuation in
          Task.detached {
            for await _ in stream { break }
            continuation.resume()
          }
        }
        finished.fulfill()
        return ready
      })
    XCTAssertThrowsError(
      try gate.run(check: {}) {
        XCTFail("overlapping capture")
        throw Refusal.forbidden
      }) { XCTAssertTrue($0 is CaptureBusy) }
    let fence = SessionFence(activity: { 0 })
    try fence.open("next", 2)
    try fence.check("next", 2)
    release.finish()
    wait(for: [finished], timeout: 2)
    let retryEnd = ContinuousClock.now + .seconds(2)
    var next: Frame?
    repeat {
      next = try? gate.run(check: {}) {
        Frame(window: 8, bounds: ready.bounds, captured: .now, png: Data([2]),
          width: 40, height: 40, regions: [], thumbnail: nil)
      }
    } while next == nil && ContinuousClock.now < retryEnd
    XCTAssertEqual(next?.png, Data([2]))
    var polled = false
    XCTAssertThrowsError(
      try CaptureGate().run(check: {
        if polled { throw Refusal.stale }
        polled = true
      }) {
        try await Task.sleep(for: .seconds(3))
        throw Refusal.unavailable
      }
    ) { XCTAssertEqual($0 as? Refusal, .stale) }
  }
}

extension FrameTests {
  final class OverlayRecorder: VisualPresenting {
    var lights: [(window: UInt32, owner: String)] = []
    var points: [(window: UInt32, point: CGPoint, gesture: VisualGesture, owner: String, seq: Int)] = []
    var clears: [String] = []
    var clearsAll = 0
    var onLight: (() -> Void)?
    var onPoint: (() -> Void)?
    func deliver(connection: String?, event: VisualFeedbackAction) {
      switch event {
      case .light(let window, let owner):
        lights.append((window, owner))
        onLight?()
      case .point(let window, let owner, let sequence, let x, let y, let gesture):
        onPoint?()
        points.append((window, CGPoint(x: x, y: y), gesture, owner, sequence))
      case .clear(let owner):
        clears.append(owner)
      case .clearAll:
        clearsAll += 1
      }
    }
  }

  func testFeedbackTracksAndPresentsAuthorizedOperations() throws {
    let now = ContinuousClock.now
    let presenter = OverlayRecorder()
    let coordinator = VisualCoordinator(now: { now }, presenter: presenter)
    let a = SessionFence(activity: { 0 })
    let b = SessionFence(activity: { 0 })
    let rect = CGRect(x: -600, y: -50, width: 400, height: 300)
    let target = VisualTarget(pid: 5, window: 6, revision: 4, rect: rect, display: 8)
    let point = CGPoint(x: -570, y: 45)
    func acquire(_ name: String, _ fence: SessionFence, action: String = "action") throws -> VisualSlot {
      coordinator.beginTurn(connection: name, turn: "one")
      coordinator.acquire(connection: name, turn: "one", fence: fence, lease: "lease",
        epoch: 1, actionID: action)
      return try XCTUnwrap(coordinator.slot(fence, lease: "lease", epoch: 1))
    }
    let first = try acquire("a", a)
    XCTAssertNil(coordinator.slot(b, lease: "lease", epoch: 1))
    XCTAssertNil(coordinator.slot(a, lease: "other", epoch: 1))
    XCTAssertNil(coordinator.slot(a, lease: "lease", epoch: 2))
    XCTAssertNil(coordinator.slot(a, lease: "lease", epoch: 1, actionID: "other"))
    var visible = true
    let stream = try XCTUnwrap(coordinator.track(first, target: target) { visible })
    XCTAssertEqual(presenter.lights.count, 0)
    coordinator.verify(stream)
    XCTAssertEqual(presenter.lights.map(\.window), [6])
    XCTAssertEqual(presenter.lights.last?.owner, "one")
    // Visual feedback does not require the app to remain frontmost.
    coordinator.post(stream, seq: 2, point: point, event: .click(count: 2, holdMs: 0))
    XCTAssertEqual(presenter.points.count, 1)
    guard case .click(let count, let hold) = presenter.points[0].gesture else {
      return XCTFail("Expected click gesture")
    }
    XCTAssertEqual(count, 2)
    XCTAssertEqual(hold, 0)
    XCTAssertEqual(presenter.points[0].point, CGPoint(x: 30, y: 95))
    XCTAssertEqual(presenter.points[0].owner, "one")
    // Older sequence numbers and points outside the target are ignored.
    coordinator.post(stream, seq: 1, point: rect.origin, event: .move)
    coordinator.post(stream, seq: 3, point: CGPoint(x: 10, y: 10), event: .move)
    XCTAssertEqual(presenter.points.count, 1)
    coordinator.post(stream, seq: 4, point: point, event: .drag(to: CGPoint(x: -500, y: 80), durationMs: 300))
    XCTAssertEqual(presenter.points.count, 2)
    guard case .drag(let end, let ms) = presenter.points[1].gesture else {
      return XCTFail("Expected drag gesture")
    }
    XCTAssertEqual(end, CGPoint(x: 100, y: 130))
    XCTAssertEqual(ms, 300)
    // A lease probe with no cancelEpoch does not erase or renew the observation.
    coordinator.acquire(connection: "a", turn: "one", fence: a, lease: "lease",
      epoch: -1, actionID: "post-read-probe")
    XCTAssertEqual(coordinator.slot(a, lease: "lease", epoch: 1)?.actionID, "action")
    coordinator.verify(stream)
    XCTAssertEqual(presenter.lights.count, 1)
    // Lost visibility revokes the drawings and blocks late pointer posts.
    visible = false
    coordinator.verify(stream)
    XCTAssertEqual(presenter.clears, ["one"])
    coordinator.post(stream, seq: 5, point: point, event: .move)
    XCTAssertEqual(presenter.points.count, 2)
    visible = true
    coordinator.verify(stream)
    XCTAssertEqual(presenter.lights.count, 2)
    // A new action takes over the slot; its predecessor can no longer post.
    let repeated = try acquire("a", a, action: "action-2")
    coordinator.post(stream, seq: 6, point: point, event: .move)
    XCTAssertEqual(presenter.points.count, 2)
    let repositioned = try XCTUnwrap(coordinator.track(repeated, target: target) { true })
    coordinator.verify(repositioned)
    coordinator.post(repositioned, seq: 1, point: CGPoint(x: -470, y: 45), event: .move)
    XCTAssertEqual(presenter.points.last?.point, CGPoint(x: 130, y: 95))
    // A second connection takes ownership and clears the first connection's drawing.
    coordinator.beginTurn(connection: "b", turn: "one")
    coordinator.acquire(connection: "b", turn: "one", fence: b, lease: "lease",
      epoch: 1, actionID: "action")
    XCTAssertNil(coordinator.slot(a, lease: "lease", epoch: 1))
    XCTAssertEqual(presenter.clears, ["one", "one"])
    let second = try XCTUnwrap(coordinator.slot(b, lease: "lease", epoch: 1))
    let other = try XCTUnwrap(coordinator.track(second, target: target) { true })
    coordinator.verify(other)
    XCTAssertEqual(presenter.lights.last?.window, 6)
    // Per-connection disable clears only that connection; global disable clears all.
    coordinator.setEnabled(false, connection: "b", turn: "one")
    XCTAssertEqual(presenter.clears.last, "one")
    coordinator.setEnabled(false, connection: "b", turn: "stale")
    XCTAssertEqual(presenter.clears.count, 3)
    coordinator.setEnabled(false)
    XCTAssertEqual(presenter.clearsAll, 1)
    coordinator.setEnabled(true)
    let final = try XCTUnwrap(coordinator.track(try acquire("a", a, action: "action-3"), target: target) { true })
    coordinator.verify(final)
    coordinator.endTurn(connection: "a", turn: "one")
    XCTAssertEqual(presenter.clears.last, "one")
  }

  func testVisualFeedbackActionEncodesTheWirePayload() throws {
    let action = VisualFeedbackAction.point(
      window: 42, owner: "turn", sequence: 3, x: 12.5, y: 30,
      gesture: .drag(to: CGPoint(x: 40.5, y: 30), milliseconds: 200))
    let data = try JSONSerialization.data(withJSONObject: action.jsonObject)
    XCTAssertEqual(
      try JSONSerialization.jsonObject(with: data) as? NSDictionary,
      [
        "kind": "point", "owner": "turn", "window": "42", "sequence": 3, "x": 12.5, "y": 30,
        "gesture": ["kind": "drag", "toX": 40.5, "toY": 30, "durationMs": 200],
      ] as NSDictionary)
  }

  func testFeedbackMapsLogicalPoints() {
    let display = CGRect(x: -1440, y: -120, width: 1440, height: 900)
    let cocoa = CGRect(x: -1440, y: 100, width: 1440, height: 900)
    let rect = CGRect(x: -700, y: -60, width: 600, height: 400)
    XCTAssertEqual(VisualTarget.panelFrame(rect, display: display, screen: cocoa),
      CGRect(x: -700, y: 540, width: 600, height: 400))
    XCTAssertEqual(VisualTarget.cocoaPoint(CGPoint(x: -650, y: -25), display: display, screen: cocoa),
      CGPoint(x: -650, y: 905))
    XCTAssertNil(VisualTarget.cocoaPoint(CGPoint(x: 10, y: -25), display: display, screen: cocoa))
    XCTAssertNil(VisualTarget.cocoaPoint(rect.origin, display: display, screen: cocoa.insetBy(dx: 1, dy: 0)))
    XCTAssertNil(VisualTarget.panelFrame(rect.offsetBy(dx: 200, dy: 0),
      display: display, screen: cocoa))
  }

  func testFeedbackCannotOutliveItsLastHostSignalBeforeFirstObservation() throws {
    var now = ContinuousClock.now
    let presenter = OverlayRecorder()
    let coordinator = VisualCoordinator(now: { now }, presenter: presenter)
    let fence = SessionFence(appMode: true, activity: { 0 })
    let target = VisualTarget(pid: 2, window: 3, revision: 1,
      rect: CGRect(x: 0, y: 0, width: 100, height: 100), display: 1)
    func acquire() throws -> VisualSlot {
      coordinator.acquire(connection: "c", turn: "t", fence: fence, lease: "l",
        epoch: 1, actionID: "read")
      return try XCTUnwrap(coordinator.slot(fence, lease: "l", epoch: 1))
    }
    coordinator.beginTurn(connection: "c", turn: "t")
    let late = try acquire()
    now += .milliseconds(651)
    XCTAssertNil(coordinator.track(late, target: target) { true })
    coordinator.keepAlive(connection: "c", turn: "t")
    XCTAssertNil(coordinator.track(late, target: target) { true })
    let current = try acquire()
    let live = try XCTUnwrap(coordinator.track(current, target: target) { true })
    coordinator.verify(live)
    XCTAssertEqual(presenter.lights.count, 1)
    let cleared = presenter.clears.count
    now += .milliseconds(700)
    coordinator.verify(live)
    XCTAssertEqual(presenter.clears.count, cleared + 1)
    XCTAssertNil(coordinator.slot(fence, lease: "l", epoch: 1))
    coordinator.keepAlive(connection: "c", turn: "t")
    let fresh = try acquire()
    let early = try XCTUnwrap(coordinator.track(fresh, target: target) { false })
    coordinator.post(early, point: CGPoint(x: 20, y: 30), event: .move)
    coordinator.verify(early)
    XCTAssertTrue(presenter.points.isEmpty, "An unverified target must never receive a pointer")
    let valid = try XCTUnwrap(coordinator.track(fresh, target: target) { true })
    coordinator.post(valid, point: CGPoint(x: 20, y: 30), event: .move)
    coordinator.verify(valid)
    XCTAssertEqual(presenter.points.map(\.point), [CGPoint(x: 20, y: 30)])

    // The input lane can advance while the worker is delivering the first border.
    let racing = try XCTUnwrap(coordinator.track(fresh, target: target) { true })
    coordinator.post(racing, point: CGPoint(x: 35, y: 40), event: .move)
    presenter.onLight = {
      coordinator.post(racing, point: CGPoint(x: 75, y: 80), event: .move)
    }
    presenter.onPoint = {
      presenter.onPoint = nil
      coordinator.post(racing, point: CGPoint(x: 90, y: 95), event: .move)
    }
    defer {
      presenter.onLight = nil
      presenter.onPoint = nil
    }
    coordinator.verify(racing)
    XCTAssertEqual(presenter.points.suffix(2).map(\.point), [
      CGPoint(x: 75, y: 80), CGPoint(x: 90, y: 95),
    ])
  }
}

extension FrameTests {
  func testFeedbackWireRequiresTheLiveLeaseAndAllowsNoGeometry() throws {
    let coordinator = VisualCoordinator.shared
    let context = ConnectionContext(channels: [:], host: 1, scheduler: RequestScheduler())
    defer {
      context.cancelWork()
      coordinator.setEnabled(true)
    }
    let fence = SessionFence(activity: { 0 })
    try fence.open("l", 2)
    func send(_ method: String, _ payload: Object, lease: String = "l") throws {
      let h: Object = ["v": 2, "seq": 1, "connection": "c", "requestId": "r", "timeoutMs": 500,
        "method": method, "leaseId": lease]
      let data = try JSONSerialization.data(withJSONObject: [
        "kind": "request", "payload": payload, "header": h,
      ] as Object)
      let (header, body, _) = try Wire.request(data, 1)
      try fence.check(header.string("leaseId"))
      try context.feedback(header.string("method"), body)
    }
    let begin: Object = ["turn": "first", "animation": true]
    XCTAssertThrowsError(try send("turn.begin", begin, lease: "wrong"))
    XCTAssertThrowsError(try send("turn.begin", ["turn": "first", "animation": 1]))
    XCTAssertThrowsError(try send("feedback.keepAlive", ["turn": "first", "point": [1, 2]]))
    try send("turn.begin", begin)
    func acquire() -> VisualSlot? {
      context.acquireFeedback(["leaseId": "l"],
        payload: ["cancelEpoch": 2, "operationId": "a"], fence: fence)
      return coordinator.slot(fence, lease: "l", epoch: 2)
    }
    XCTAssertNotNil(acquire())
    try send("feedback.preference", ["turn": "first", "animation": false])
    XCTAssertNil(acquire())
    try send("feedback.preference", begin)
    XCTAssertNil(coordinator.slot(fence, lease: "l", epoch: 2))
    XCTAssertNotNil(acquire())
    try send("turn.end", ["turn": "other"])
    XCTAssertNotNil(coordinator.slot(fence, lease: "l", epoch: 2))
    // Control and work may cross when the Host replaces a turn on a live connection.
    try send("turn.begin", ["turn": "second", "animation": true])
    try send("turn.end", ["turn": "first"])
    XCTAssertEqual(acquire()?.turn, "second")
    try send("turn.end", ["turn": "second"])
    XCTAssertNil(acquire())
  }
}
