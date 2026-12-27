import AppKit

extension VisualSlot {
  // Re-read only the bound process/window and permissions. Background
  // applications have no foreground focus, so visibility does not require
  // the target application to be frontmost.
  @discardableResult
  func follow(_ identity: WindowIdentity, revision: Int, activity: Int) -> VisualStream? {
    let window = identity.window
    let owner = window.owner
    guard owner.pid != getpid(), let id = identity.screenID, id != kCGNullWindowID,
      !PixelControl.sensitive(identity.title) else { return nil }
    let target = VisualTarget(pid: owner.pid, window: id, revision: revision,
      rect: identity.rect, display: identity.pointerDisplay?.id ?? 0)
    return VisualCoordinator.shared.track(self, target: target) { [self] in
      do {
        try fence.check(lease, epoch)
        try fence.requireControl()
        guard fence.activity == activity, desktopAvailable(), Permissions.probe().ready,
          owner.isCurrent, !PixelControl.sensitive(identity.title) else { return false }
        try fence.check(lease, epoch)
        return fence.activity == activity
      } catch { return false }
    }
  }

  @discardableResult
  func follow(_ observation: Observation, activity: Int) -> VisualStream? {
    guard observation.revision["controlEpoch"] == epoch,
      let revision = observation.revision["geometryRevision"],
      !observation.elements.contains(where: { PixelControl.sensitive($0.rawLabel ?? "") }),
      observation.window.window.owner.isCurrent
    else { return nil }
    return follow(observation.window, revision: revision, activity: activity)
  }

  func confirmedClick(_ observation: Observation, element: ElementState, activity: Int) {
    guard let stream = follow(observation, activity: activity),
      let frame = element.frame, frame.isFiniteRect, !frame.isEmpty, stream.target.rect.contains(frame)
    else { return }
    let point = CGPoint(x: frame.midX, y: frame.midY)
    VisualCoordinator.shared.post(stream, seq: nil, point: point, event: .click(count: 1, holdMs: 0))
  }
}

extension Desktop {
  // Emit a window border cue for an authorized operation that is not tied to
  // an Observation/WindowIdentity stream (app activation, off-screen capture,
  // or metadata-only restoration).
  func lightWindow(_ call: MethodCall, lease: String, window: CGWindowID, activity: Int? = nil) {
    guard window != kCGNullWindowID,
      let slot = VisualCoordinator.shared.slot(
        access, lease: lease, epoch: call.epoch, actionID: call.operation)
    else { return }
    VisualCoordinator.shared.light(
      slot, window: window, pid: process.pid, activity: activity ?? access.activity)
  }
}

extension VisualCoordinator {
  private static func isAnimatorWindow(_ number: Int) -> Bool {
    guard number > 0,
      let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(number)) as? [[String: Any]],
      let row = rows.first, let pid = row[kCGWindowOwnerPID as String] as? pid_t,
      let application = NSRunningApplication(processIdentifier: pid)
    else { return false }
    return application.executableURL?.lastPathComponent == "agh-cua-animator"
  }

  // NSWindow can include a click-through animator panel in a window-number
  // query. Skip only the standalone animator's process, never another app's.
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
    var top = NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: 0)
    var guardCount = 0
    while top > 0, isAnimatorWindow(top), guardCount < 8 {
      top = NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: top)
      guardCount += 1
    }
    return top
  }
}
