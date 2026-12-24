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

package enum VisualEvent { case move, click, drag, release }

package struct VisualFrame {
  package let target: VisualTarget
  package let deadline: ContinuousClock.Instant
  package let opacity: CGFloat
  package let pointer: CGPoint?
  package let rings: [CGFloat]
}

package struct VisualMotion {
  package init() {}
  package typealias Instant = ContinuousClock.Instant
  private var point: CGPoint?
  private var from: CGPoint?
  private var started: Instant?
  private var held = false
  private var clicks = [Instant]()
  package var previous: (point: CGPoint, until: Instant)?

  private func progress(_ start: Instant, at now: Instant, ms: Int) -> CGFloat {
    let duration = start.duration(to: now)
    return min(1, max(0, duration / Duration.milliseconds(ms)))
  }

  private func position(at now: Instant, reduced: Bool) -> CGPoint? {
    guard let point, let started, held || now < started + .milliseconds(350) else { return nil }
    guard let from, !reduced else { return point }
    let t = progress(started, at: now, ms: 100)
    return CGPoint(x: from.x + (point.x - from.x) * t, y: from.y + (point.y - from.y) * t)
  }

  package mutating func receive(_ event: VisualEvent, at location: CGPoint, now: Instant) {
    let prior = previous.flatMap { now < $0.until ? $0.point : nil }
    from = event == .move ? position(at: now, reduced: false) ?? prior : nil
    previous = nil
    if point != location || event == .move || event == .release { clicks.removeAll() }
    if event == .click { clicks = Array(clicks.suffix(1)) + [now] }
    point = location
    started = now
    held = event == .drag
  }

  package func continuation(at now: Instant) -> (point: CGPoint, until: Instant)? {
    guard !held, let point = position(at: now, reduced: false), let started else { return nil }
    return (point, started + .milliseconds(350))
  }

  package func frame(_ target: VisualTarget, since: Instant, now: Instant, deadline: Instant, reduced: Bool)
    -> VisualFrame
  {
    let rings = clicks.compactMap { click -> CGFloat? in
      guard now < click + .milliseconds(200) else { return nil }
      return reduced ? 14 : 4 + 16 * progress(click, at: now, ms: 200)
    }
    return VisualFrame(target: target, deadline: deadline, opacity: reduced ? 1 : progress(since, at: now, ms: 120),
      pointer: position(at: now, reduced: reduced), rings: rings)
  }
}
