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
  func testLocalizedSignInButton() { checkWindow("Log on") }
}

extension ParentPixelTests {
  func testAllAXStringsAreInspectedEvenWithAnOrdinaryTitle() throws {
    let bounds = CGRect(x: 0, y: 0, width: 480, height: 300)
    let root = PixelControl(role: "AXWindow", subrole: "AXStandardWindow",
                            frame: bounds, label: "Editor", value: nil)
    let button = PixelControl(role: "AXButton", subrole: nil,
                              frame: CGRect(x: 40, y: 90, width: 250, height: 30),
                              label: "Save", value: nil)
    XCTAssertEqual(try PixelControl.regions([root, button], in: bounds).count, 1)
    for text in ["ＡＰＩ＿ＫＥＹ", "Log–On", "Recovery phrase", "Enter PIN", "private.key",
                 "安全码", "密鑰", "助记词", "MFA", "Sign on", "Passphrase", "凭据"] {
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
