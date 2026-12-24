import AppKit

extension VisualSlot {
  // Re-read only the bound process/window and focus metadata. A heartbeat
  // never enumerates AX content or captures pixels.
  @discardableResult
  func follow(_ identity: WindowIdentity, revision: Int, activity: Int) -> VisualStream? {
    let window = identity.window
    let owner = window.owner
    guard owner.pid != getpid(), let id = identity.screenID, let display = identity.pointerDisplay,
      !PixelControl.sensitive(identity.title) else { return nil }
    let target = VisualTarget(pid: owner.pid, window: id, revision: revision,
      rect: identity.rect, display: display.id)
    return VisualCoordinator.shared.track(self, target: target) { [self] in
      do {
        try fence.check(lease, epoch)
        try fence.requireControl()
        guard fence.activity == activity, desktopAvailable(), Permissions.probe().ready,
          let app = try? owner.validate(), app.isActive, !app.isHidden,
          NSWorkspace.shared.frontmostApplication == app,
          PointerDisplay(identity.rect) == display else { return false }
        try identity.check()
        let context = AXContext(window)
        guard context.window == window.ax, let focus = context.focus,
          focus.belongs(to: owner.pid), focus == window.ax || focus.same(kAXWindowAttribute, window.ax),
          try focus.subrole() != kAXSecureTextFieldSubrole,
          try window.ax.checkedRead(kAXModalAttribute) as? Bool == false
        else { return false }
        for field in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute] {
          if let value = try focus.checkedRead(field) {
            guard let text = value as? String, text.utf8.count <= 512,
              !PixelControl.sensitive(text) else { return false }
          }
        }
        try WindowLayer.requireVisible(id: id, pid: owner.pid, bounds: identity.rect)
        try fence.check(lease, epoch)
        return fence.activity == activity
      } catch { return false }
    }
  }

  @discardableResult
  func follow(_ observation: Observation, activity: Int) -> VisualStream? {
    guard observation.revision["controlEpoch"] == epoch,
      let revision = observation.revision["geometryRevision"],
      observation.complete || observation.visual?.inspection != nil,
      !observation.elements.contains(where: { PixelControl.sensitive($0.rawLabel ?? "") })
    else { return nil }
    return follow(observation.window, revision: revision, activity: activity)
  }

  func confirmedClick(_ observation: Observation, element: ElementState, activity: Int) {
    guard let stream = follow(observation, activity: activity),
      let frame = element.frame, frame.isFiniteRect, !frame.isEmpty, stream.target.rect.contains(frame)
    else { return }
    let point = CGPoint(x: frame.midX, y: frame.midY)
    VisualCoordinator.shared.post(stream, seq: 1, point: point, event: .click)
  }
}

extension VisualCoordinator {
  // NSWindow can include a mouse-transparent panel in a window-number
  // query. Skip only that exact helper window, never another application's.
  static func topWindow(at point: CGPoint) -> Int {
    var ids = [CGDirectDisplayID](repeating: 0, count: 2)
    var count: UInt32 = 0
    guard CGGetDisplaysWithPoint(point, 2, &ids, &count) == .success, count == 1,
      let screen = NSScreen.screens.first(where: {
        ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
          == ids[0]
      }),
      let cocoa = VisualTarget.cocoaPoint(point, display: CGDisplayBounds(ids[0]), screen: screen.frame)
    else { return 0 }
    let top = NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: 0)
    guard let panel = shared.panelID, top == Int(panel) else { return top }
    return NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: top)
  }
}
