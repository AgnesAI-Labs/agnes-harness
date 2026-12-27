#if DEBUG || AGH_RELEASE
  import AppKit
  import SwiftUI

  private final class GuidePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { close() }
  }

  @MainActor
  public final class PermissionGuideController: NSObject, NSWindowDelegate,
    NSApplicationDelegate
  {
    private let panel = GuidePanel(
      contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    private let state: PermissionState
    private var timer: Timer?
    private var tracking: Timer?
    private var owner: pid_t?
    private var settings: NSRunningApplication?
    private var windowID = kCGNullWindowID
    private var lifetime = SettingsLifetime()
    private var fastUntil = ContinuousClock.now
    private var ended = false
    private var host: NSHostingView<PermissionGuideView>?
    private var lastSettings: NSRect?
    private var initialScreen: NSScreen?

    // No application object, TCC requests, or event monitoring for --guide-check.
    nonisolated public static func check() throws -> Bool {
      try checkDesktop()
      let endpoint = try SharedEndpoint.current(IndependentLaunch.runtime())
      do { return try inputAvailable(endpoint.inspect(), path: LoginLock.loginPath()) }
      catch LocalHandshake.Failure.timeout { exit(75) }
      catch LocalHandshake.Failure.version { exit(78) }
    }

    nonisolated static func inputAvailable(_ live: [String: Bool]?, path: @autoclosure () throws -> String) throws -> Bool {
      guard let live else { return try LoginLock.inspectAvailability(path: path()) }
      guard live["locked"] == false, let isolated = live["inputIsolated"] else {
        throw Refusal.unavailable
      }
      return !isolated
    }

    // Discovery has no input lane. A paired session may already hold LoginLock.
    nonisolated public static func checkDesktop() throws {
      _ = try InstalledApp().current()
      guard desktopAvailable() else { throw Refusal.unavailable }
    }

    public static func run(selection: String? = nil, owner: pid_t? = nil) throws {
      let lock = try LoginLock()
      defer { withExtendedLifetime(lock) {} }
      let install = try InstalledApp()
      let state = try PermissionState(
        verify: install.current, desktop: desktopAvailable, read: Permissions.probe)
      if let selection {
        switch selection {
        case "accessibility": state.select(.accessibility)
        case "screenRecording": state.select(.screen)
        default: throw Refusal.forbidden
        }
      }
      if state.completed { return }
      let app = NSApplication.shared
      app.setActivationPolicy(.accessory)
      let controller = PermissionGuideController(state: state)
      controller.owner = owner
      app.delegate = controller
      withExtendedLifetime(controller) { app.run() }
    }

    private init(state: PermissionState) {
      self.state = state
      super.init()
      state.dismiss = { [weak self] in self?.panel.close() }
    }

    public func applicationDidFinishLaunching(_ notification: Notification) {
      let workspace = NSWorkspace.shared.notificationCenter
      for name in [
        NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification,
        NSWorkspace.screensDidSleepNotification,
      ] {
        workspace.addObserver(self, selector: #selector(endGuide), name: name, object: nil)
      }
      DistributedNotificationCenter.default().addObserver(
        self, selector: #selector(endGuide), name: .init("com.apple.screenIsLocked"),
        object: nil, suspensionBehavior: .deliverImmediately)
      panel.delegate = self
      // Settings can activate on a different Space during launch. The tracked
      // window controls visibility, so the panel must not be pinned to the
      // Space on which the helper started.
      panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
      panel.title = "AGH Computer Use · 系统权限"
      panel.isReleasedWhenClosed = false
      panel.isFloatingPanel = true
      panel.hidesOnDeactivate = false
      panel.level = .floating
      panel.backgroundColor = .clear
      panel.isOpaque = false
      panel.hasShadow = true
      panel.becomesKeyOnlyIfNeeded = true
      panel.isMovable = false
      panel.isExcludedFromWindowsMenu = true
      initialScreen =
        NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
      guard let frame = initialScreen?.visibleFrame, state.current() != nil else {
        panel.close()
        return
      }
      let view = NSHostingView(
        rootView: PermissionGuideView(state: state, width: min(580, frame.width - 32)))
      view.sizingOptions = [.intrinsicContentSize]
      state.resize = { [weak self] in
        DispatchQueue.main.async { self?.layout() }
      }
      host = view
      panel.contentView = view
      state.openSettings(state.selected)
      follow()
      let poller = Timer(
        timeInterval: 0.75, target: self, selector: #selector(poll), userInfo: nil, repeats: true)
      timer = poller
      RunLoop.main.add(poller, forMode: .common)
    }

    // Bind to the first visible main Settings window. Subsequent updates query
    // only that window's public geometry, even before either permission is granted.
    private func settingsWindow() -> SettingsLifetime.Observation {
      if settings == nil {
        settings =
          NSRunningApplication.runningApplications(
            withBundleIdentifier: "com.apple.systempreferences"
          ).first
      }
      guard let settings else { return .missing }
      if settings.isTerminated { return .terminated }
      let options: CGWindowListOption =
        windowID == kCGNullWindowID
        ? [.optionOnScreenOnly, .excludeDesktopElements] : [.optionIncludingWindow]
      guard let primary = NSScreen.screens.first,
        let rows = CGWindowListCopyWindowInfo(options, windowID) as? [[String: Any]]
      else { return .missing }
      for row in rows where row[kCGWindowOwnerPID as String] as? Int32 == settings.processIdentifier
      {
        guard let id = row[kCGWindowNumber as String] as? CGWindowID,
          row[kCGWindowLayer as String] as? Int == 0,
          let bounds = row[kCGWindowBounds as String] as? [String: Any],
          let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
        else { continue }
        if windowID == kCGNullWindowID {
          guard rect.width > 420, rect.height > 300 else { continue }
          windowID = id
        }
        guard id == windowID else { continue }
        guard row[kCGWindowIsOnscreen as String] as? Bool == true,
          !settings.isHidden, !rect.isEmpty
        else { return .hidden }
        return .visible(
          NSRect(
            x: rect.minX, y: primary.frame.maxY - rect.maxY,
            width: rect.width, height: rect.height))
      }
      return .missing
    }

    @objc private func follow() {
      guard !ended else { return }
      let observation = settingsWindow()
      let now = ContinuousClock.now
      switch lifetime.update(observation, now: now) {
      case .close:
        panel.close()
        return
      case .hide:
        if panel.isVisible { panel.orderOut(nil) }
        lastSettings = nil
      case .show(let frame):
        if frame != lastSettings {
          lastSettings = frame
          fastUntil = now + .milliseconds(350)
          layout()
        }
        if !panel.isVisible || !panel.isOnActiveSpace { panel.orderFrontRegardless() }
      }
      let interval = lastSettings == nil ? 0.12 : (now < fastUntil ? 1.0 / 45 : 0.075)
      let next = Timer(
        timeInterval: interval, target: self, selector: #selector(follow), userInfo: nil,
        repeats: false)
      tracking = next
      RunLoop.main.add(next, forMode: .common)
    }

    static func position(size: NSSize, on frame: NSRect, beside target: NSRect?) -> NSRect {
      let safe = frame.insetBy(dx: 8, dy: 8)
      func clamp(_ x: CGFloat, _ y: CGFloat) -> NSRect {
        NSRect(
          x: max(safe.minX, min(x, safe.maxX - size.width)),
          y: max(safe.minY, min(y, safe.maxY - size.height)), width: size.width, height: size.height
        )
      }
      guard let target else { return clamp(safe.minX, safe.minY) }
      let x = target.midX - size.width / 2
      let y = target.midY - size.height / 2
      let choices = [
        clamp(x, target.minY - size.height - 10),
        clamp(target.minX - size.width - 10, y), clamp(target.maxX + 10, y),
        clamp(x, target.maxY + 10),
      ]
      return choices.first { !$0.intersects(target) } ?? clamp(safe.minX, safe.minY)
    }

    private func layout() {
      guard !ended, let host, let target = lastSettings else { return }
      let screen =
        NSScreen.screens.max { a, b in
          func area(_ frame: CGRect) -> CGFloat {
            let overlap = frame.intersection(target)
            return overlap.isNull ? 0 : overlap.width * overlap.height
          }
          return area(a.frame) < area(b.frame)
        } ?? initialScreen
      guard let frame = screen?.visibleFrame else { return }
      let next = Self.position(size: host.intrinsicContentSize, on: frame, beside: target)
      if next != panel.frame {
        panel.setFrame(next, display: true)
        panel.invalidateShadow()
      }
    }

    public func windowDidBecomeKey(_ notification: Notification) { state.refresh() }

    @objc private func poll() {
      if let owner, kill(owner, 0) != 0 {
        panel.close()
        return
      }
      state.refresh()
      layout()
      if state.damaged { timer?.invalidate() }
    }

    @objc private func endGuide(_ notification: Notification) { panel.close() }

    public func windowWillClose(_ notification: Notification) {
      ended = true
      tracking?.invalidate()
      state.stop()
      timer?.invalidate()
      NSWorkspace.shared.notificationCenter.removeObserver(self)
      DistributedNotificationCenter.default().removeObserver(self)
      panel.delegate = nil
      host = nil
      panel.contentView = nil
      NSApp.terminate(nil)
    }
  }
#endif
