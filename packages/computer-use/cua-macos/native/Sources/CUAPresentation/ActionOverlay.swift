import CUADomain
import AppKit

/// One non-activating, mouse-transparent panel owned by the signed helper.
/// The drawing surface is flipped, so all dimensions below are logical points.
@MainActor
package final class ActionOverlay {
  private final class Panel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
  }

  private final class Surface: NSView {
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    var frameToDraw: VisualFrame?

    override func draw(_ dirtyRect: NSRect) {
      NSColor.clear.setFill()
      dirtyRect.fill(using: .copy)
      guard let frame = frameToDraw else { return }
      let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
      let color = dark
        ? NSColor(srgbRed: 130/255, green: 164/255, blue: 1, alpha: 1)
        : NSColor(srgbRed: 49/255, green: 92/255, blue: 232/255, alpha: 1)
      // Cross-process windows do not expose an AppKit corner radius.
      let border = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 10, yRadius: 10)
      (dark ? NSColor.black : NSColor.white).withAlphaComponent(frame.opacity).setStroke()
      border.lineWidth = 4
      border.stroke()
      color.withAlphaComponent(frame.opacity).setStroke()
      border.lineWidth = 2
      border.stroke()
      guard let tip = frame.pointer else { return }
      color.setStroke()
      for radius in frame.rings {
        let circle = NSBezierPath(ovalIn: CGRect(x: tip.x - radius, y: tip.y - radius,
          width: 2 * radius, height: 2 * radius))
        circle.lineWidth = 2
        circle.stroke()
      }
      let arrow = NSBezierPath()
      arrow.move(to: tip)
      for (x, y): (CGFloat, CGFloat) in [(20, 13), (12, 14), (16, 22), (11, 24), (7, 16), (1, 21)] {
        arrow.line(to: CGPoint(x: tip.x + x, y: tip.y + y))
      }
      arrow.close()
      arrow.lineJoinStyle = .round
      arrow.lineWidth = 1.5
      color.setFill()
      arrow.fill()
      NSColor.white.setStroke()
      arrow.stroke()
    }
  }

  private let panel = Panel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
    backing: .buffered, defer: false)
  private let surface = Surface()
  package var number: CGWindowID? { CGWindowID(exactly: panel.windowNumber) }

  package init(invalidate: @escaping @MainActor () -> Void) {
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.isReleasedWhenClosed = false
    panel.animationBehavior = .none
    panel.collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
    panel.level = .floating
    panel.hidesOnDeactivate = false
    panel.isExcludedFromWindowsMenu = true
    panel.sharingType = .none
    panel.setAccessibilityElement(false)
    surface.setAccessibilityElement(false)
    surface.wantsLayer = true
    panel.contentView = surface

    // Process lifetime, like the coordinator and panel.
    let center = NSWorkspace.shared.notificationCenter
    for name in [NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.willSleepNotification,
      NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification]
    {
      _ = center.addObserver(forName: name, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { invalidate() }
      }
    }
    _ = NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
      object: nil, queue: .main) { _ in MainActor.assumeIsolated { invalidate() } }
  }

  package func draw(_ frame: VisualFrame) {
    let target = frame.target
    guard let number, number != kCGNullWindowID, number != target.window,
      let screen = NSScreen.screens.first(where: {
        ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
          == target.display
      }),
      let rect = VisualTarget.panelFrame(target.rect, display: CGDisplayBounds(target.display),
        screen: screen.frame),
      NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid
    else { clear(); return }
    if panel.frame != rect { panel.setFrame(rect, display: false) }
    guard panel.frame == rect, panel.backingScaleFactor == screen.backingScaleFactor,
      panel.isOnActiveSpace, panel.ignoresMouseEvents, !panel.canBecomeKey, !panel.canBecomeMain
    else { clear(); return }
    // Fail dark in the compositor even if the main run loop stalls.
    // The model opacity stays zero. Only a fresh verification buys time.
    let remaining = ContinuousClock.now.duration(to: frame.deadline) / Duration.seconds(1)
    guard remaining > 0, let layer = surface.layer else { clear(); return }
    let visible = CABasicAnimation(keyPath: "opacity")
    visible.fromValue = 1
    visible.toValue = 1
    visible.duration = remaining
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layer.opacity = 0
    layer.add(visible, forKey: "verified")
    CATransaction.commit()
    surface.frameToDraw = frame
    surface.needsDisplay = true
    if !panel.isVisible { panel.orderFrontRegardless() }
  }

  package func clear() {
    if panel.isVisible { panel.orderOut(nil) }
    surface.layer?.removeAnimation(forKey: "verified")
    surface.frameToDraw = nil
  }
}
