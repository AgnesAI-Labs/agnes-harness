#if DEBUG || AGH_RELEASE
  import AppKit
  import SwiftUI

  enum PermissionKind: CaseIterable {
    case accessibility, screen

    var name: String {
      switch self {
      case .accessibility: return "辅助功能"
      case .screen: return "屏幕录制"
      }
    }

    var settings: URL {
      let pane: String
      switch self {
      case .accessibility: pane = "Accessibility"
      case .screen: pane = "ScreenCapture"
      }
      return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_" + pane)!
    }

    func granted(_ probe: Permissions) -> Bool {
      switch self {
      case .accessibility: return probe.accessibility
      case .screen: return probe.screen
      }
    }

    @MainActor func requestFromButton() {
      switch self {
      case .accessibility:
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true]
        _ = AXIsProcessTrustedWithOptions(options as CFDictionary)
      case .screen: _ = CGRequestScreenCaptureAccess()
      }
    }
  }

  // One state per local panel. Only preflight results, never a request's return
  // value or a completed drag, can advance a step.
  @MainActor final class PermissionState: ObservableObject {
    @Published private(set) var probe: Permissions
    @Published private(set) var selected: PermissionKind
    @Published private(set) var requested = Set<PermissionKind>()
    @Published private(set) var damaged = false
    @Published var showHelp = false
    var completed: Bool { active && selected.granted(probe) }
    private var active = true
    private let verify: () throws -> URL
    private let desktop: () -> Bool
    private let read: () -> Permissions
    var dismiss: () -> Void = {}
    var resize: () -> Void = {}

    init(
      verify: @escaping () throws -> URL, desktop: @escaping () -> Bool,
      read: @escaping () -> Permissions
    ) throws {
      self.verify = verify
      self.desktop = desktop
      self.read = read
      _ = try verify()
      guard desktop() else { throw Refusal.unavailable }
      let initial = read()
      probe = initial
      selected = initial.accessibility && !initial.screen ? .screen : .accessibility
    }

    func stop() { active = false }

    func current() -> URL? {
      guard active else { return nil }
      guard let url = try? verify() else {
        active = false
        damaged = true
        return nil
      }
      guard desktop() else {
        stop()
        dismiss()
        return nil
      }
      return url
    }

    func select(_ kind: PermissionKind) {
      guard current() != nil else { return }
      selected = kind
    }

    func refresh() {
      guard current() != nil else { return }
      probe = read()
    }

    func request(_ kind: PermissionKind, perform: (PermissionKind) -> Void) {
      guard kind == selected, !requested.contains(kind) else { return }
      refresh()
      guard active, selected == kind, !kind.granted(probe) else { return }
      requested.insert(kind)
      perform(kind)
      refresh()
    }

    func openSettings(_ kind: PermissionKind) {
      guard kind == selected, current() != nil else { return }
      if !NSWorkspace.shared.open(kind.settings), current() != nil {
        showHelp = true
        NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Applications/System Settings.app"))
      }
    }
  }
#endif
