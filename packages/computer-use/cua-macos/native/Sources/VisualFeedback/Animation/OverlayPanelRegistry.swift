import CoreGraphics
import Foundation

/// Panel numbers owned by the animation overlay, shared with window enumeration so helper
/// captures and pointer hit-testing never mistake a feedback panel for an application window.
enum OverlayPanelRegistry {
  private static let lock = NSLock()
  private static var panels = Set<CGWindowID>()

  static func add(_ id: CGWindowID) {
    guard id != 0, id != kCGNullWindowID else { return }
    _ = lock.withLock { panels.insert(id) }
  }

  static func remove(_ id: CGWindowID) {
    _ = lock.withLock { panels.remove(id) }
  }

  static func contains(_ id: CGWindowID) -> Bool {
    lock.withLock { panels.contains(id) }
  }

  static var first: CGWindowID? {
    lock.withLock { panels.first }
  }
}
