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

  func testMisdirectedOrSkippedStepCannotAdvanceOrCertifyRelease() throws {
    let config = try binding(.middle, drag: true)
    let pair = try XCTUnwrap(config.pointer)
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
