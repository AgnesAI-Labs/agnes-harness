import CUADomain
import AppKit

package struct VisualTarget: Equatable {
  package init(pid: pid_t, window: CGWindowID, revision: Int, rect: CGRect, display: CGDirectDisplayID) {
    self.pid = pid
    self.window = window
    self.revision = revision
    self.rect = rect
    self.display = display
  }
  package let pid: pid_t
  package let window: CGWindowID
  package let revision: Int
  package let rect: CGRect
  package let display: CGDirectDisplayID

  // AX and CG use global top-left points. Convert relative to the actual
  // display. Local points already include any screenshot scaling.
  package static func cocoaPoint(_ point: CGPoint, display: CGRect, screen: CGRect) -> CGPoint? {
    guard display.isFiniteRect, screen.isFiniteRect, display.size == screen.size,
      display.contains(point) else { return nil }
    return CGPoint(x: screen.minX + point.x - display.minX,
      y: screen.maxY - (point.y - display.minY))
  }

  package static func panelFrame(_ rect: CGRect, display: CGRect, screen: CGRect) -> CGRect? {
    guard rect.isFiniteRect, !rect.isEmpty, display.contains(rect),
      let top = cocoaPoint(rect.origin, display: display, screen: screen) else { return nil }
    return CGRect(x: top.x, y: top.y - rect.height, width: rect.width, height: rect.height)
  }

  package func local(_ point: CGPoint) -> CGPoint? {
    guard point.x.isFinite, point.y.isFinite, rect.contains(point) else { return nil }
    return CGPoint(x: point.x - rect.minX, y: point.y - rect.minY)
  }
}

package enum VisualEvent {
  case move
  case click(count: Int, holdMs: Int)
  case drag(to: CGPoint, durationMs: Int)
  case release
}
