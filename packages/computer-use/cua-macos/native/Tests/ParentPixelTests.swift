import ApplicationServices
import CoreGraphics
import XCTest
@testable import CUAFeatures

// Only synthetic AX facts; no windows, screen access or real secrets.
final class ParentPixelTests: XCTestCase {
  private func checkWindow(_ label: String, file: StaticString = #filePath, line: UInt = #line) {
    let bounds = CGRect(x: 0, y: 0, width: 480, height: 300)
    let root = PixelControl(role: "AXWindow", subrole: "AXStandardWindow",
                            frame: bounds, label: "Editor", value: nil)
    let button = PixelControl(role: "AXButton", subrole: nil,
                              frame: CGRect(x: 40, y: 90, width: 250, height: 30),
                              label: label, value: nil)
    XCTAssertThrowsError(try PixelControl.regions([root, button], in: bounds),
                         "sensitive button exposed: " + label, file: file, line: line)
  }
  func testExistingProtectedLabel() { checkWindow("Password") }
  func testCredentialButton() { checkWindow("API Key: FAKE-TEST-ONLY") }
  func testLocalizedCredentialButton() { checkWindow("密钥：仅供测试") }
  func testNavigationLabelsDoNotClassifyTheWindow() {
    for label in ["Log on", "Log–On", "MFA", "Sign on", "Sign in", "Login", "登录", "授权", "权限", "Verification", "Permission"] {
      XCTAssertFalse(PixelControl.sensitive(label), label)
    }
  }
}

extension ParentPixelTests {
  func testUnknownChildrenCannotBeInterpretedAsAnEmptyLeaf() throws {
    func children(_ status: AXError, _ values: [Int]?, role: String = "AXButton",
      count: (AXError, Int) = (.success, 0)) throws -> [Int]
    {
      try PixelScan<Int>.children(role: role, remaining: 499, count: { count }) { _ in (status, values) }
    }
    XCTAssertEqual(try children(.attributeUnsupported, nil, count: (.attributeUnsupported, 0)), [])
    XCTAssertEqual(try children(.noValue, nil), [])
    XCTAssertEqual(try children(.success, [1], count: (.success, 1)), [1])
    XCTAssertThrowsError(try children(.attributeUnsupported, nil, role: "AXGroup"))
    XCTAssertThrowsError(try children(.cannotComplete, nil))
    XCTAssertThrowsError(try children(.success, nil))
    XCTAssertThrowsError(try children(.noValue, nil, count: (.success, 1)))
    XCTAssertThrowsError(try children(.attributeUnsupported, nil, count: (.success, 1)))
    XCTAssertThrowsError(try children(.success, [1], count: (.success, 2)))
    XCTAssertThrowsError(try children(.success, [], count: (.cannotComplete, 0)))
    for size in [-1, 2, Int.max] {
      XCTAssertThrowsError(try PixelScan<Int>.children(role: "AXWindow", remaining: 1,
        count: { (.success, size) }) { _ in
          XCTFail("requested children outside the privacy budget")
          return (.success, [])
        })
    }
    var size = 1
    XCTAssertThrowsError(try PixelScan<Int>.children(role: "AXGroup", remaining: 1,
      count: { (.success, size) }) { limit in
        XCTAssertEqual(limit, 1)
        size = 2
        return (.success, [1])
      }) { XCTAssertEqual($0 as? Refusal, .stale) }
  }

  func testIndependentScanRequiresCompleteStableEvidenceWithinItsOwnBudget() throws {
    let bounds = CGRect(x: -200, y: 0, width: 180, height: 90)
    let root = PixelControl(role: "AXWindow", subrole: "AXStandardWindow",
      frame: bounds, label: "Editor", value: nil)
    let group = PixelControl(role: "AXGroup", subrole: nil, frame: bounds, label: "", value: nil)
    let button = PixelControl(role: "AXButton", subrole: nil,
      frame: CGRect(x: -180, y: 10, width: 90, height: 20), label: "Save", value: nil)
    func scan(depth: Int = 12, leaf: Int = 99, hint: String? = nil,
      late: Bool = false, check: () throws -> Void = {}) throws -> PixelScan<Int>
    {
      var time = ContinuousClock.now
      return try PixelScan(root: 0, bounds: bounds, now: { time }, check: check) { node, _, level, remaining in
        if level == 12 { XCTAssertEqual(remaining, 0) }
        if node == leaf {
          if late { time += .seconds(2) }
          var item = button
          item.metadata = [hint]
          return (item, [])
        }
        return (node == 0 ? root : group, [node == depth - 1 ? leaf : node + 1])
      }
    }
    let baseline = try scan()
    XCTAssertEqual(baseline.regions.map(\.rect), [button.frame])
    XCTAssertNoThrow(try baseline.verify(scan()))
    XCTAssertThrowsError(try baseline.verify(scan(leaf: 100)))
    XCTAssertThrowsError(try baseline.verify(scan(hint: "Save as")))
    XCTAssertThrowsError(try scan(depth: 13))
    XCTAssertThrowsError(try scan(late: true))
    XCTAssertThrowsError(try scan(hint: "Password"))
    XCTAssertThrowsError(try scan(check: { throw Refusal.stale })) {
      XCTAssertEqual($0 as? Refusal, .stale)
    }
    for children in [[1, 1], [0], Array(1...500)] {
      XCTAssertThrowsError(try PixelScan(root: 0, bounds: bounds, check: {}) { node, _, _, _ in
        node == 0 ? (root, children) : (button, [])
      })
    }
    XCTAssertThrowsError(try PixelScan(root: 0, bounds: bounds, check: {}) { node, _, _, _ in
      if node == 2 { throw Refusal.unavailable }
      return node == 0 ? (root, [1, 2]) : (button, [])
    })
  }

  func testAllAXStringsAreInspectedEvenWithAnOrdinaryTitle() throws {
    let bounds = CGRect(x: 0, y: 0, width: 480, height: 300)
    let root = PixelControl(role: "AXWindow", subrole: "AXStandardWindow",
                            frame: bounds, label: "Editor", value: nil)
    let button = PixelControl(role: "AXButton", subrole: nil,
                              frame: CGRect(x: 40, y: 90, width: 250, height: 30),
                              label: "Save", value: nil)
    XCTAssertEqual(try PixelControl.regions([root, button], in: bounds).count, 1)
    let caption = PixelControl(role: "AXStaticText", subrole: nil,
      frame: CGRect(x: 30, y: 160, width: 120, height: 20), label: "", value: nil)
    let atLimit = [root, button] + Array(repeating: caption, count: 498)
    XCTAssertEqual(try PixelControl.regions(atLimit, in: bounds).count, 1)
    XCTAssertThrowsError(try PixelControl.regions(atLimit + [caption], in: bounds))
    for text in ["ＡＰＩ＿ＫＥＹ", "Access key", "Recovery phrase", "Enter PIN", "private.key",
                 "安全码", "密鑰", "助记词", "TOTP", "Session Cookie", "Passphrase", "凭据"] {
      var hinted = button
      for index in 0..<4 {
        hinted.metadata = [nil, nil, nil, nil]
        hinted.metadata[index] = text
        XCTAssertThrowsError(try PixelControl.regions([root, hinted], in: bounds))
      }
      let window = PixelControl(role: root.role, subrole: root.subrole, frame: bounds,
                                label: text, value: nil)
      XCTAssertThrowsError(try PixelControl.regions([window, button], in: bounds))
      let field = PixelControl(role: "AXTextField", subrole: nil,
                               frame: CGRect(x: 20, y: 150, width: 180, height: 22),
                               label: "Field", value: text)
      XCTAssertThrowsError(try PixelControl.regions([root, button, field], in: bounds))
    }
  }
}
