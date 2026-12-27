import Carbon
import CUADomain
import ApplicationServices
import Foundation

public struct Permissions: Codable {
  package let accessibility: Bool
  package let screen: Bool
  package init(accessibility: Bool, screen: Bool) {
    self.accessibility = accessibility
    self.screen = screen
  }
  public static let denied = Permissions(accessibility: false, screen: false)
  package static var accessibilityGranted: Bool { AXIsProcessTrusted() }

  public static func probe() -> Permissions {
    Permissions(
      accessibility: accessibilityGranted, screen: CGPreflightScreenCaptureAccess())
  }

  public static func capabilityStatus() -> [String: Bool] {
    let current = probe()
    return [
      "accessibility": current.accessibility, "screen": current.screen,
      "inputMonitoring": CGPreflightListenEventAccess(), "locked": !desktopAvailable(),
    ]
  }

  package var ready: Bool { accessibility && screen }

  public var allowed: [String] {
    var names = [String]()
    if accessibility { names.append("ax") }
    if screen { names.append("window") }
    return names
  }
}

package func desktopAvailable() -> Bool {
  guard let session = CGSessionCopyCurrentDictionary() as? Object else { return false }
  return session["kCGSSessionOnConsoleKey"] as? Bool == true
    && session["CGSSessionScreenIsLocked"] as? Bool != true && !IsSecureEventInputEnabled()
}
