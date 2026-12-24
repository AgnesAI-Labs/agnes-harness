import AppKit
import XCTest

@testable import CUAFeatures
@testable import MacPrivateAPI

// Inert records only. Neither a WindowServerAPI instance nor a monitor
// process is needed to exercise the two halves of a watched press.
final class DirectedPointerTests: XCTestCase {
  private typealias Step = WindowPointerPress.Step
  private let host = PrivateAPIHost(build: "fixture", arch: "arm64", wordSize: 8)
  private let window = PointerWindow(number: 72, bounds: CGRect(x: -100, y: 10, width: 100, height: 90))
  private let start = CGPoint(x: -90, y: 20), end = CGPoint(x: -10, y: 60)
  private let timing = PointerRequest.DragTiming(duration: 400, steps: 4)

  private func binding(_ button: PointerRequest.Button, drag: Bool) throws -> KeyWatch.Binding {
    var params: Object = ["appHandle": "a", "windowId": "w", "mouseButton": button.rawValue,
      "modifiers": ["shift"], "relative": true]
    let fields: Object = drag ? ["fromX": 100, "fromY": 112, "toX": 900, "toY": 556] : ["x": 100, "y": 112]
    params.merge(fields) { $1 }
    let request = try PointerRequest(method: drag ? "drag" : "click", params: params, drag: timing)
    let press = try XCTUnwrap(request.press)
    let geometry = FrameGeometry(bounds: window.bounds, width: 200, height: 180)
    func point(_ endpoint: PointerRequest.Endpoint) throws -> CGPoint {
      guard case .point(let x, let y) = endpoint else { throw Refusal.stale }
      return try geometry.pointer(x, y, pixel: request.pixel, revealed: [])
    }
    let to: CGPoint?
    if case .drag(_, let last) = request.operation { to = try point(last) } else { to = nil }
    let pair = PointerPair(button: press.button, flags: press.flags.rawValue, clicks: press.count,
      start: try point(request.start), end: to, drag: press.drag, window: window)
    let config = KeyWatch.Binding(parent: 77, target: 42, launched: 1, tag: 13, code: 0,
      hold: press.duration, pointer: pair)
    let wire = try JSONEncoder().encode(config)
    XCTAssertLessThanOrEqual(wire.count, 512)
    return try JSONDecoder().decode(KeyWatch.Binding.self, from: wire)
  }

  private func approval(_ button: PointerRequest.Button, dragging: Bool) -> WindowPointerPress.Approval {
    .init(accepted: .init(host: host, mechanisms: [.axIdentity, .privatePID, .windowPointer],
      receipts: [.process(.skyLight), .window(.skyLight)]), button: button,
      dragging: dragging, flags: CGEventFlags.maskShift.rawValue, clicks: 1)
  }

  func testWindowPressRefusesBeforeDownWithoutIndependentRouteAndReleaseEvidence() throws {
    let all = Set(PrivateSymbol.allCases)
    let input = try binding(.right, drag: true)
    for releasing in [false, true] {
      for fault in ["permission", "button", "click", "host", "pid", "point", "field", "identity",
        "disabled", "edge", "truncated"] {
        var config = input
        var symbols = all
        if fault == "pid" { symbols.remove(.postPID) }
        if fault == "point" { symbols.remove(.localPoint) }
        if fault == "field" { symbols.remove(.integerField) }
        if fault == "identity" { symbols.remove(.axWindow) }
        if fault == "edge" {
          config.pointer?.window = .init(number: 72, bounds: CGRect(x: -100, y: 10, width: 90, height: 90))
        }
        let state = PrivateAvailability(
          host: fault == "host" ? .init(build: "other", arch: "arm64", wordSize: 8) : host,
          symbols: symbols, disabled: fault == "disabled" ? [.windowPointer] : [])
        let proof = approval(fault == "button" ? .middle : .right, dragging: fault != "click")
        XCTAssertThrowsError(try WindowPointerPress(config, releasing: releasing, availability: state,
          approvals: [proof], postAllowed: fault != "permission") { steps, _, _ in
            XCTAssertEqual(fault, "truncated")
            return steps.dropLast().map { _ in { XCTFail("posted a partial batch"); return false } }
          }, fault)
      }
    }
  }

  func testDirectedButtonsReleaseOnceOnOriginalWindowAtLastConfirmedPoint() throws {
    let state = PrivateAvailability(host: host, symbols: Set(PrivateSymbol.allCases))
    for button in [PointerRequest.Button.left, .right, .middle] {
      for count in -1...timing.steps {
        let dragging = count >= 0
        let config = try binding(button, drag: dragging)
        let pair = try XCTUnwrap(config.pointer)
        XCTAssertEqual(pair.flags, CGEventFlags.maskShift.rawValue)
        XCTAssertEqual(config.hold, dragging ? 400 : button == .left ? 1 : 28)
        var trace = [Step]()
        var confirmed = 0
        let receipt = PointerReceipt(pair, sender: config.parent, tag: config.tag, pid: config.target,
          acknowledgeMove: { confirmed += 1; return true })
        func prepare(_ releasing: Bool) throws -> WindowPointerPress {
          try WindowPointerPress(config, releasing: releasing, availability: state,
            approvals: [approval(button, dragging: dragging)], postAllowed: true) { steps, target, _ in
              XCTAssertEqual(target, self.window)
              XCTAssertEqual(steps.count, dragging ? 5 : 1)
              return steps.map { step in
                {
                  trace.append(step)
                  receipt.observeTagged(step.type, pid: releasing ? getpid() : config.parent, point: step.point,
                    destination: 42, under: 72, handler: 72)
                  return true
                }
              }
            }
        }
        let sender = try prepare(false), watcher = try prepare(true)
        XCTAssertTrue(trace.isEmpty)
        XCTAssertTrue(sender.post(button.down, at: start))
        let motion = PointerMotion(from: start, to: pair.end, drag: pair.drag)
        if dragging {
          for index in 0..<timing.steps {
            let pulse = motion.advance(now: { motion.began + .milliseconds(index * 100) }) { point, current in
              guard index < count, current() else { return false }
              return sender.post(button.drag, at: point)
            }
            if index >= count { XCTAssertEqual(pulse, .interrupted) }
          }
        }
        let last = CGPoint(x: -90 + 20 * max(count, 0), y: 20 + 10 * max(count, 0))
        XCTAssertEqual(receipt.position, last)
        XCTAssertEqual(confirmed, max(count, 0))
        var sockets: [Int32] = [-1, -1]
        try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
        let link = try WatchLink(sockets[0]), parent = try WatchLink(sockets[1])
        XCTAssertTrue(parent.send(Data([1])))
        parent.end()
        XCTAssertTrue(KeyWatch.monitor(link, hold: config.hold, receipt: receipt, dragging: dragging,
          canRelease: { true }) {
            XCTAssertTrue(watcher.post(button.up, at: receipt.position))
          })
        XCTAssertFalse(watcher.post(button.up, at: last))
        XCTAssertFalse(sender.post(button.down, at: start))
        XCTAssertEqual(trace.first, Step(type: button.down, point: start))
        XCTAssertEqual(trace.last, Step(type: button.up, point: last))
        XCTAssertEqual(trace.count, 2 + max(count, 0))
        XCTAssertEqual(receipt.complete(hold: config.hold), !dragging || count == timing.steps)
      }
    }
  }

  func testTrackingBindsForegroundReceiptsWithoutGrantingWindowRouting() throws {
    for directed in [false, true] {
      for number: CGWindowID? in [nil, 72, 73] {
        let binding = AXWindowBinding(pid: 42, launched: 1, element: "original", number: number)
        func resolve(_ screen: CGWindowID?, _ catalog: CGWindowID?) throws -> PointerDelivery.Target {
          try .resolve(binding, screen: screen, catalog: catalog, directed: directed)
        }
        XCTAssertThrowsError(try resolve(nil, 72))
        XCTAssertThrowsError(try resolve(0, 0))
        XCTAssertThrowsError(try resolve(72, nil))
        XCTAssertThrowsError(try resolve(72, 73))
        if number == 73 || (directed && number == nil) {
          XCTAssertThrowsError(try resolve(72, 72))
          continue
        }
        let target = try resolve(72, 72)
        XCTAssertTrue(target.matches(pid: 42, under: 72, handler: 72))
        XCTAssertFalse(target.matches(pid: 42, under: 72, handler: 73))
        XCTAssertFalse(target.matches(pid: 42, under: 0, handler: 0))
        XCTAssertFalse(target.matches(pid: 43, under: 72, handler: 72))
      }
    }
  }

  func testPIDReleaseRequiresTheSameSoleWindowEvenAfterDisconnect() throws {
    func layer(_ id: CGWindowID, _ level: Int = 0, _ pid: pid_t = 42) -> WindowLayer {
      .init(id: id, pid: pid, bounds: window.bounds, layer: level, alpha: 1)
    }
    let target = layer(72)
    let original = try PIDPointerReceiver(pid: 42, peers: [1], layers: [target])
    XCTAssertEqual(original.window, window)
    let changed = WindowLayer(id: 72, pid: 42, bounds: target.bounds.offsetBy(dx: 1, dy: 0), layer: 0, alpha: 1)
    func disconnect(_ peers: [Int], _ layers: [WindowLayer], safe: Bool, missing: Bool = false) throws {
      let pair = PointerPair(button: .left, flags: 0, clicks: 1, start: start, end: nil,
        foreground: original.window)
      let receipt = PointerReceipt(pair, sender: 77, tag: 13, pid: 42)
      // A tagged down with missing window fields requires cleanup but
      // cannot certify delivery, even if the original window survives.
      receipt.observeTagged(.leftMouseDown, pid: 77, point: start, destination: 42,
        under: missing ? 0 : 72, handler: missing ? 0 : 72)
      var sockets: [Int32] = [-1, -1]
      try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
      let link = try WatchLink(sockets[0]), parent = try WatchLink(sockets[1])
      try parent.beginPost()
      parent.end()
      var releases = [CGPoint]()
      let ok = KeyWatch.monitor(link, hold: KeyWatch.heldLimit, receipt: receipt, onFailure: { _ in },
        canRelease: { (try? PIDPointerReceiver(pid: 42, peers: peers, layers: layers)) == original }) {
          releases.append(receipt.position)
          receipt.observeTagged(.leftMouseUp, pid: getpid(), point: receipt.position,
            destination: 42, under: 72, handler: 72)
        }
      XCTAssertEqual(releases, safe ? [start] : [])
      XCTAssertEqual(ok, safe && !missing)
      XCTAssertEqual(receipt.received(), safe && !missing)
    }
    try disconnect([1], [target], safe: true)
    try disconnect([1], [target], safe: true, missing: true)
    try disconnect([1], [layer(73, 0, 55), target], safe: true)
    try disconnect([2], [target], safe: false)
    try disconnect([1, 2], [target], safe: false)
    for layers in [[layer(73)], [changed], [target, layer(73, 1)], [target, layer(73)],
      [layer(72, 0, 55)], [target, layer(72, 1, 55)], []] {
      try disconnect([1], layers, safe: false)
    }
  }

  func testMisdirectedOrSkippedStepCannotAdvanceOrCertifyRelease() throws {
    let config = try binding(.middle, drag: true)
    let pair = try XCTUnwrap(config.pointer)
    // A PID-local tap must not certify a different receiver in the same app.
    var foreground = pair
    foreground.foreground = window
    XCTAssertFalse(foreground.valid)
    foreground.window = nil
    XCTAssertTrue(foreground.valid)
    XCTAssertLessThanOrEqual(try JSONEncoder().encode(KeyWatch.Binding(parent: 77, target: 42,
      launched: 1, tag: 13, code: 0, hold: 400, pointer: foreground)).count, 512)
    XCTAssertFalse(PointerDelivery.Target(pid: 42, window: 0).matches(pid: 42, under: 0, handler: 0))
    XCTAssertFalse(PointerDelivery.Target(pid: 0, window: 72).matches(pid: 0, under: 72, handler: 72))
    for fault in ["down", "window", "move", "up", "none"] {
      let receipt = PointerReceipt(foreground, sender: 77, tag: 13, pid: 42)
      receipt.observeTagged(.otherMouseDown, pid: 77, point: start,
        destination: fault == "down" ? 43 : 42, under: fault == "window" ? 73 : 72, handler: 72)
      XCTAssertEqual(receipt.held, fault != "down" && fault != "window")
      let path = try XCTUnwrap(PointerDragPath(from: start, to: end, drag: timing))
      for step in 1...path.steps {
        receipt.observeTagged(.otherMouseDragged, pid: 77, point: path.point(step),
          destination: 42, under: 72, handler: fault == "move" && step == 2 ? 73 : 72)
      }
      if fault == "move" { XCTAssertEqual(receipt.position, path.point(1)) }
      receipt.observeTagged(.otherMouseUp, pid: getpid(), point: receipt.position,
        destination: 42, under: fault == "up" ? 73 : 72, handler: 72)
      XCTAssertEqual(receipt.received(), fault == "none", fault)
      XCTAssertEqual(receipt.complete(hold: config.hold), fault == "none", fault)
    }
    for fault in ["process", "under", "handler", "skip", "up", "lost"] {
      let receipt = PointerReceipt(pair, sender: 77, tag: 13, pid: 42,
        acknowledgeMove: { fault != "lost" })
      receipt.observeTagged(.otherMouseDown, pid: 77, point: start, destination: 42, under: 72, handler: 72)
      let move = CGPoint(x: -70, y: 30)
      receipt.observeTagged(.otherMouseDragged, pid: 77, point: fault == "skip" ? end : move,
        destination: fault == "process" ? 41 : 42, under: fault == "under" ? 71 : 72,
        handler: fault == "handler" ? 71 : 72)
      XCTAssertEqual(receipt.position, ["lost", "up"].contains(fault) ? move : start)
      receipt.observeTagged(.otherMouseUp, pid: getpid(), point: receipt.position,
        destination: 42, under: 72, handler: fault == "up" ? 71 : 72)
      XCTAssertFalse(receipt.received(), fault)
      XCTAssertFalse(receipt.complete(hold: config.hold), fault)
    }
  }
}
