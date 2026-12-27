import AppKit
import XCTest

@testable import CUAFeatures

final class WindowLayoutTests: XCTestCase {
  func testWindowListUsesOnlyTheBoundAppHandle() {
    XCTAssertNoThrow(try signedCall("listWindows", ["appHandle": "a"]))
    XCTAssertThrowsError(try signedCall("listWindows", ["appHandle": "a", "layout": true]))
  }
  func testStrictLayoutRequestsAndSingleDisplayDestinations() throws {
    let screen = CGRect(x: -900, y: 0, width: 900, height: 800)
    let rect = CGRect(x: -600, y: 40, width: 300, height: 200)
    func result(_ action: WindowLayout, _ fields: Object) throws -> [CGFloat]? {
      var r = fields
      r["appHandle"] = "a"
      r["windowId"] = "window"
      return try action.destination(action.argument(r), from: rect, display: screen)
        .map(WindowLayout.bounds)
    }
    XCTAssertEqual(try result(.move, ["x": -480, "y": 110]), [-480, 110, 300, 200])
    XCTAssertEqual(try result(.resize, ["width": 310, "height": 260]), [-600, 40, 310, 260])
    for bad in [["x": -600, "y": 40], ["x": -200, "y": 10], ["x": -500],
      ["x": -500.5, "y": 50], ["x": -500, "y": true], ["x": -470, "y": 50, "pid": 42]] as [Object] {
      XCTAssertThrowsError(try result(.move, bad))
    }
    for width in [0, -1, 601, true, Double.nan] as [Any] {
      XCTAssertThrowsError(try result(.resize, ["width": width, "height": 100]))
    }
    for action in [WindowLayout.close, .minimize, .restore] {
      XCTAssertNil(try result(action, [:]))
      XCTAssertThrowsError(try result(action, ["force": true]))
    }
  }

  func testCloseRequiresOnlyOriginalTargetGone() throws {
    let before = ["a", "b"]
    func check(_ after: [String], _ action: WindowLayout = .close) throws -> Bool {
      try action.membersMatch(selected: "a", before: before, after: after)
    }
    XCTAssertTrue(try check(["b"]))
    XCTAssertFalse(try check(["b", "a"]))
    XCTAssertTrue(try check(["b", "a"], .minimize))
    XCTAssertThrowsError(try check(["b"], .resize))
    for bad in [[], ["a"], ["b", "b"], ["b", "replacement"], ["a", "b", "sheet"]] {
      XCTAssertThrowsError(try check(bad))
    }
    let bounds = CGRect(x: 0, y: 0, width: 100, height: 100)
    let parked = WindowLayer(id: 8, pid: 42, bounds: .zero, layer: 0, alpha: 1, onScreen: false)
    XCTAssertThrowsError(try WindowSnapshot.checkRemoval([parked], pid: 42, id: 8, bounds: bounds))
    func closed(_ read: () throws -> [WindowLayer]) throws -> Bool {
      try WindowLayout.closed(pid: 42, id: 8, bounds: bounds, read: read)
    }
    XCTAssertThrowsError(try WindowLayout.closed(pid: 42, id: nil, bounds: bounds) { [] })
    XCTAssertFalse(try closed { throw Refusal.unavailable })
    XCTAssertFalse(try closed { [parked] })
    XCTAssertThrowsError(try closed { throw CancellationError() })
    XCTAssertThrowsError(try closed { [WindowLayer(id: 9, pid: 42, bounds: bounds, layer: 0, alpha: 1)] })
    XCTAssertTrue(try closed { [] })
  }

  func testLayoutNeedsVerifiedReadback() throws {
    for layout in WindowLayout.allCases {
      let fence = SessionFence(activity: { 0 })
      try fence.open("lab", 1)
      let command = WindowCommand(lease: "lab", operation: ref(), action: layout.rawValue,
        target: "doc", epoch: 1, mechanism: layout.mechanism, deadline: .now + .seconds(1))
      XCTAssertThrowsError(try command.run(access: fence, activity: 0, resolve: { layout.mechanism }) {
        $0.dispatched = true
      }) { XCTAssertEqual($0 as? Refusal, .unconfirmed) }
      XCTAssertThrowsError(try command.run(access: fence, activity: 0, resolve: { layout.mechanism }) {
        _ in XCTFail("Replayed")
      })
    }
  }
}

#if DEBUG
extension WindowLayoutTests {
  // AppKit owns the mutations here. This exercises actual WindowServer matching
  // and replacement detection, not cross-process Accessibility permissions.
  func testLocalDocumentGeometryAndReplacement() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_PLACEMENT_LAB"] == "1")
    let deadline = ContinuousClock.now + .seconds(8)
    while desktopAvailable() && !ActivityTracker.idle && ContinuousClock.now < deadline {
      Thread.sleep(forTimeInterval: 0.1)
    }
    try XCTSkipUnless(desktopAvailable() && ActivityTracker.idle &&
      CGDisplayIsAsleep(CGMainDisplayID()) == 0, "Requires an idle, awake desktop")
    try MainActor.assumeIsolated {
      let app = NSApplication.shared
      let front = try XCTUnwrap(NSWorkspace.shared.frontmostApplication)
      let key = app.keyWindow
      func make(_ x: CGFloat) -> NSWindow {
        let window = NSWindow(contentRect: CGRect(x: x, y: 160, width: 220, height: 120),
          styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "Document"
        window.animationBehavior = .none
        window.isReleasedWhenClosed = false
        window.orderBack(nil)
        return window
      }
      let a = make(60), b = make(360)
      defer { PointerLab.close(b); if a.isVisible { PointerLab.close(a) } }
      let original = [a, b]
      let id = CGWindowID(a.windowNumber)
      let peer = PointerLab.bounds(b.frame)
      @MainActor func read(_ window: NSWindow) throws -> CGRect {
        try PointerLab.checkPlacement(window)
        let rect = PointerLab.bounds(window.frame)
        let layers = try WindowLayer.current(includingOffscreenFor: getpid())
        let binding = WindowPlacement(hidden: false, minimized: false, pid: getpid(), bounds: rect,
          index: 0, peers: [rect, peer], layers: layers)
        print("Local layout", WindowLayout.bounds(rect), "matching layers",
          layers.filter { $0.pid == getpid() && $0.bounds == rect && $0.layer == 0 }.map(\.onScreen),
          "state", binding.state)
        if window !== a && layers.contains(where: { $0.pid == getpid() && $0.id == id }) {
          XCTAssertNil(binding.id)
          XCTAssertEqual(binding.state, "unknown")
        } else {
          XCTAssertEqual(binding.id, CGWindowID(window.windowNumber))
        }
        XCTAssertEqual(PointerLab.bounds(b.frame), peer)
        try demand(NSWorkspace.shared.frontmostApplication == front && app.keyWindow === key)
        return rect
      }
      try PointerLab.checkPlacement(b)
      let screen = CGDisplayBounds(CGMainDisplayID())
      let initial = try read(a)
      let move = try WindowLayout.move.argument(["appHandle": "lab", "windowId": "a",
        "x": 84, "y": Int(initial.minY) - 20])
      let moved = try XCTUnwrap(WindowLayout.move.destination(move, from: initial, display: screen))
      a.setFrameTopLeftPoint(CGPoint(x: moved.minX, y: screen.maxY - moved.minY))
      XCTAssertEqual(try read(a), moved)
      let resize = try WindowLayout.resize.argument(["appHandle": "lab", "windowId": "a",
        "width": 242, "height": 180])
      let sized = try XCTUnwrap(WindowLayout.resize.destination(resize, from: moved, display: screen))
      a.setFrame(PointerLab.bounds(sized), display: true)
      XCTAssertEqual(try read(a), sized)
      XCTAssertEqual(id, CGWindowID(a.windowNumber))
      a.performClose(nil)
      XCTAssertTrue(try WindowLayout.close.membersMatch(selected: a, before: original,
        after: original.filter(\.isVisible)))
      let replacement = make(84)
      defer { PointerLab.close(replacement) }
      replacement.setFrame(PointerLab.bounds(sized), display: true)
      XCTAssertEqual(try read(replacement), sized)
      XCTAssertNotEqual(id, CGWindowID(replacement.windowNumber))
      XCTAssertThrowsError(try WindowLayout.move.membersMatch(selected: a, before: original,
        after: [replacement, b]))
      XCTAssertThrowsError(try WindowSnapshot.checkRemoval(WindowLayer.current(), pid: getpid(),
        id: id, bounds: sized))
    }
  }
}
#endif
