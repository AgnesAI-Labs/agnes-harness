import AppKit
import CryptoKit
import XCTest

@testable import CUAFeatures

final class NativeMethodTests: XCTestCase {
  func testDesktopPermissionsSeparateAXFromPixelOperations() {
    let ax = Permissions(accessibility: true, screen: false)
    let all = Permissions(accessibility: true, screen: true)
    let pixelsOnly = Permissions(accessibility: false, screen: true)
    let branches: [(CUAProtocol.Method, Object, Bool)] = [
      (.getApp, [:], true), (.listWindows, [:], true), (.getState, [:], true), (.invoke, [:], true),
      (.pressKey, [:], true), (.wait, ["condition": "tree"], true),
      (.wait, ["condition": "stable", "source": "tree"], true),
      (.screenshot, [:], false), (.wait, ["condition": "pixels"], false),
      (.wait, ["condition": "stable", "source": "pixels"], false),
      (.click, ["elementId": "id"], true), (.mouseMove, ["x": 1, "relative": true], true),
      (.click, ["x": 1], false), (.mouseMove, ["x": 1, "relative": false], false),
      (.scroll, ["x": 0], false), (.drag, ["fromX": 0], false),
    ]
    for (kind, params, allowsAX) in branches {
      let required = MethodAccess(kind, params)
      func permits(_ grants: Permissions) -> Bool {
        var queried = false
        func screen() -> Bool {
          queried = true
          return grants.screen
        }
        let allowed = required.permits(accessibility: grants.accessibility, screen: screen())
        XCTAssertEqual(queried, grants.accessibility && !allowsAX, kind.rawValue)
        return allowed
      }
      XCTAssertEqual(permits(ax), allowsAX, kind.rawValue)
      XCTAssertTrue(permits(all))
      XCTAssertFalse(permits(pixelsOnly))
      XCTAssertFalse(permits(.denied))
    }
  }

  func testMethodBindsUnmodifiedRequestToLeaseAndGrant() throws {
    let key = SymmetricKey(size: .bits256)
    let id = UUID().uuidString
    let request = #"{"method":"listWindows","params":{"appHandle":"app-🪟"}}"#
    let fields = ["agh-method-v2", "client", "connection", "lease", id, "read-1", "7", "2", sha(Data(request.utf8))]
    let mac = HMAC<SHA256>.authenticationCode(
      for: Data(fields.joined(separator: "\u{0}").utf8), using: key)
    let payload: Object = [
      "request": request, "grantRevision": 7, "cancelEpoch": 2,
      "operationId": id, "toolUseId": "read-1", "permit": Data(mac).base64EncodedString(),
    ]
    let call = try MethodCall(payload, connection: "connection", lease: "lease", key: key)
    XCTAssertEqual(call.method, "listWindows")
    XCTAssertEqual(call.params as? [String: String], ["appHandle": "app-🪟"])
    XCTAssertThrowsError(
      try MethodCall(payload, connection: "connection", lease: "other", key: key))
    for (field, value) in [
      "toolUseId": "read-2", "grantRevision": 6, "cancelEpoch": 3, "request": request + " ",
      "operationId": UUID().uuidString, "action": "listWindows", "destination": "history",
    ] as Object {
      var changed = payload
      changed[field] = value
      XCTAssertThrowsError(
        try MethodCall(changed, connection: "connection", lease: "lease", key: key))
    }
  }

  func testNativeSelectionDisambiguatesWithoutSplittingGraphemes() throws {
    let value = "a🔎b🔎c"
    XCTAssertThrowsError(try TextWrite.selection(["text": "🔎"], in: value))
    XCTAssertThrowsError(try TextWrite.selection(["text": "aa"], in: "aaa"))
    XCTAssertEqual(
      try TextWrite.selection(["text": "🔎", "prefix": "b"], in: value),
      NSRange(location: 4, length: 2))
    XCTAssertEqual(
      try TextWrite.selection(
        ["text": "🔎", "suffix": "b", "selectionType": "cursor_after"],
        in: value), NSRange(location: 3, length: 0))
    XCTAssertThrowsError(try TextWrite.selection(["text": "👩"], in: "👩🏽‍🔬"))
  }

  func testNativePointerAndKeyboardParameters() throws {
    let surface: Object = ["appHandle": "a", "windowId": "w"]
    let drag = try PointerRequest(
      method: "drag",
      params: [
        "fromX": 0, "fromY": 50, "toX": 999, "toY": 500, "relative": true,
        "appHandle": "a", "windowId": "w", "modifiers": ["option", "shift"], "mouseButton": "middle",
      ])
    XCTAssertEqual(drag.start, .point(0, 50))
    guard case .drag(let press, let end) = drag.operation else { return XCTFail() }
    XCTAssertEqual(end, .point(999, 500))
    XCTAssertEqual(drag.space, .relative)
    XCTAssertEqual(press.flags, [.maskAlternate, .maskShift])
    XCTAssertEqual(press.button, .middle)
    let hover = try PointerRequest(method: "mouseMove",
      params: surface.merging(["x": 3.5, "y": 1]) { $1 })
    XCTAssertEqual(hover.start, .point(3, 1))
    XCTAssertNil(hover.press)
    XCTAssertEqual(hover.space, .pixel)
    XCTAssertThrowsError(try PointerRequest(method: "click",
      params: surface.merging(["x": 1000, "y": 2, "relative": true]) { $1 }))
    XCTAssertThrowsError(try Shortcut(params: ["appHandle": "a", "modifiers": ["command"], "key": "v"]))
    let wait = try WindowWait(
      [
        "appHandle": "a", "condition": "windows", "after": "read-1",
        "timeoutMs": 10,
      ])
    XCTAssertEqual(wait.binding, "a")
    XCTAssertEqual(wait.after, "read-1")
    XCTAssertThrowsError(
      try WindowWait(
        [
          "appHandle": "a", "condition": "windows", "windowId": "w",
          "after": "a", "timeoutMs": 10,
        ]))
    XCTAssertEqual(
      methodBounds(CGRect(x: -5, y: 1, width: 30, height: 42)) as? [String: CGFloat],
      ["x": -5, "y": 1, "width": 30, "height": 42])
  }
}
