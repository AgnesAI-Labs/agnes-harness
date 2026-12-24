import AppKit
import XCTest

@testable import CUAFeatures

private final class Counter: NSObject {
  var hits = 0
  @objc func toggle(_ sender: NSButton) { hits += 1 }
}

private final class TwinWindow: NSWindow {
  var mouseEvents = 0
  override func sendEvent(_ event: NSEvent) {
    if [.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
        .otherMouseDown, .otherMouseUp].contains(event.type) {
      mouseEvents += 1
    }
    super.sendEvent(event)
  }
}

final class TwinPointerTests: XCTestCase {
  func testBindPeerAndRefuseFocusGeometryAndOcclusionChanges() throws {
    let rect = CGRect(x: 10, y: 30, width: 200, height: 90)
    let next = rect.offsetBy(dx: 205, dy: 0)
    let overlap = next.offsetBy(dx: -30, dy: 0)
    func layer(_ id: CGWindowID, _ bounds: CGRect, _ pid: pid_t = 42) -> WindowLayer {
      WindowLayer(id: id, pid: pid, bounds: bounds, layer: 0, alpha: 1)
    }
    let a = layer(11, rect), b = layer(12, next)
    func bind(
      _ layers: [WindowLayer], peers: [Int] = [1, 2], focus: Int? = 1, peer: CGRect? = nil
    ) throws -> PointerReceiver<Int> {
      try .resolve(
        target: 1, focused: focus, id: 11, pid: 42, bounds: rect, peers: peers, layers: layers
      ) { $0 == 1 ? rect : peer ?? next }
    }
    let bound = try bind([a, b])
    XCTAssertEqual(bound, .paired(2, 12, next))
    XCTAssertTrue(bound.usesAX)
    XCTAssertEqual(try bind([b, a], peers: [2, 1]), bound)
    XCTAssertEqual(try bind([a], peers: [1]), .single)
    XCTAssertNotEqual(try bind([a, b], peers: [1, 3]), bound)
    XCTAssertNotEqual(try bind([a, layer(13, next)]), bound)
    let moved = next.offsetBy(dx: 1, dy: 0)
    XCTAssertNotEqual(try bind([a, layer(12, moved)], peer: moved), bound)
    XCTAssertThrowsError(try bind([a, b], peer: moved))
    XCTAssertThrowsError(try bind([a, b], focus: 2))
    XCTAssertThrowsError(try bind([a, b], focus: nil))
    XCTAssertThrowsError(try bind([a, b], peers: [1]))
    XCTAssertThrowsError(try bind([a, b], peers: [1, 1]))
    XCTAssertThrowsError(try bind([a, b], peers: [1, 2, 3]))
    XCTAssertThrowsError(try bind([a]))
    XCTAssertThrowsError(try bind([a, b, layer(13, moved)]))
    XCTAssertThrowsError(try bind([a, layer(11, next)]))
    XCTAssertThrowsError(try bind([layer(12, rect), layer(11, next)]))
    XCTAssertThrowsError(try bind([a, layer(12, next, 43)]))
    XCTAssertThrowsError(try bind([a, layer(12, overlap)], peer: overlap))
    XCTAssertThrowsError(try bind([layer(12, overlap), a], peer: overlap))
    XCTAssertThrowsError(try bind([layer(13, overlap, 43), a, b]))
  }

  func testNoSubstitutionForCoordinatesModifiersOrCrossWindowDrag() throws {
    func plain(_ fields: Object) throws -> Bool {
      let request: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "current"]
      return PointerPlan.plainClick(try PointerRequest(method: "click",
        params: request.merging(fields) { $1 }))
    }
    let click: Object = ["elementId": "check"]
    XCTAssertTrue(try plain(click))
    for patch: Object in [
      ["mouseButton": "middle"], ["mouseButton": "right"], ["holdMs": 35],
      ["modifiers": ["shift"]], ["clickCount": 2],
    ] {
      XCTAssertFalse(try plain(click.merging(patch) { $1 }))
    }
    XCTAssertFalse(try plain(["x": 5, "y": 6, "relative": true]))
  }

  func testFenceRejectsInterruptionAtFinalPressCheck() throws {
    for reason in ["cancel", "revoke", "takeover", "disconnect", "activity"] {
      var activity = 0
      let fence = SessionFence(activity: { activity })
      try fence.open("lab", 1)
      let owner = KeyGuardian.Owner(lease: "lab", action: "press", epoch: 1)
      var attempts = 0
      try fence.dispatch("lab", epoch: 1, action: "press", activity: 0) {
        XCTAssertTrue(fence.holding(owner, activity: 0))
        switch reason {
        case "cancel": _ = try fence.stop("lab", epoch: 1)
        case "revoke": _ = try fence.stop("lab", epoch: 2)
        case "takeover": fence.takeover()
        case "disconnect": fence.invalidate()
        default: activity += 1
        }
        XCTAssertThrowsError(try fence.checkDispatch("lab", epoch: 1, action: "press", activity: 0))
        if fence.holding(owner, activity: 0) { attempts += 1 }
      }
      XCTAssertEqual(attempts, 0, reason)
    }
  }

  // Actual local windows and AppKit actions. Focus is injected into the resolver
  // here. Only EditLab exercises the system-wide AX hit and remote dispatch.
  func testLocalTwinWindows() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_POINTER_LAB"] == "1")
    try MainActor.assumeIsolated {
      let app = NSApplication.shared
      func make(_ x: CGFloat) -> (TwinWindow, NSButton, Counter) {
        let window = TwinWindow(contentRect: CGRect(x: x, y: 200, width: 220, height: 126),
          styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Document"
        window.isReleasedWhenClosed = false
        window.animationBehavior = .none
        let counter = Counter()
        let box = NSButton(checkboxWithTitle: "Option", target: counter, action: #selector(Counter.toggle))
        box.frame = CGRect(x: 15, y: 20, width: 120, height: 26)
        window.contentView?.addSubview(box)
        window.orderBack(nil)
        return (window, box, counter)
      }
      let (a, first, target) = make(45)
      let (b, second, other) = make(285)
      defer { PointerLab.close(a, b) }
      XCTAssertEqual(a.title, b.title)
      try PointerLab.checkPlacement(a)
      try PointerLab.checkPlacement(b)
      let key = app.keyWindow, responder = a.firstResponder
      func resolve(_ layers: [WindowLayer]) throws -> PointerReceiver<NSWindow> {
        try .resolve(target: a, focused: a, id: CGWindowID(a.windowNumber), pid: getpid(),
          bounds: PointerLab.bounds(a.frame), peers: [b, a], layers: layers,
          document: { PointerLab.bounds($0.frame) })
      }
      func bind() throws -> PointerReceiver<NSWindow> {
        let layers = try WindowLayer.current().filter { $0.pid == getpid() && $0.alpha > 0 }
        XCTAssertEqual(layers.count, 2)
        return try resolve(layers)
      }
      let route = try bind()
      guard case .paired(let peer, let id, _) = route, peer === b, id == CGWindowID(b.windowNumber)
      else { return XCTFail("Wrong receiver") }
      // A real third layer must block binding until its owner removes it.
      do {
        let (extra, _, _) = make(525)
        defer { PointerLab.close(extra) }
        try PointerLab.checkPlacement(extra)
        let layers = try WindowLayer.current().filter { $0.pid == getpid() && $0.alpha > 0 }
        XCTAssertEqual(layers.count, 3)
        XCTAssertThrowsError(try resolve(layers)) { error in
          XCTAssertEqual(error as? Refusal, .ambiguous)
        }
      }
      XCTAssertEqual(try bind(), route)
      let center = CGPoint(x: first.frame.midX, y: first.frame.midY)
      let screen = a.convertPoint(toScreen: center)
      func press() throws {
        guard try bind() == route,
          let button = a.contentView?.hitTest(a.convertPoint(fromScreen: screen)) as? NSButton,
          button === first, button.window === a
        else { throw Refusal.stale }
        // Count the actual target action and read the value even if AppKit
        // reports no acknowledgement. Never retry an uncertain press.
        _ = button.accessibilityPerformPress()
      }
      let cursor = try XCTUnwrap(CGEvent(source: nil)?.location)
      let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved)
      let before = (target.hits, other.hits)
      try press()
      let stable = CGEvent(source: nil)?.location == cursor
      let quiet = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved) >= idle
      print("Twin stable=\(stable) motionIdleMonotonic=\(quiet) before=\(before) after=\((target.hits, other.hits)) mouse=\((a.mouseEvents,b.mouseEvents))")
      XCTAssertTrue(stable)
      XCTAssertEqual(before.0, 0)
      XCTAssertEqual(before.1, 0)
      b.setFrameOrigin(a.frame.origin)
      try PointerLab.checkPlacement(b)
      XCTAssertThrowsError(try press())
      XCTAssertEqual(target.hits, 1)
      XCTAssertEqual(other.hits, 0)
      XCTAssertEqual(a.mouseEvents, 0)
      XCTAssertEqual(b.mouseEvents, 0)
      XCTAssertEqual(first.state, .on)
      XCTAssertEqual(second.state, .off)
      XCTAssertTrue(key === app.keyWindow)
      XCTAssertTrue(responder === a.firstResponder)
    }
  }
}
