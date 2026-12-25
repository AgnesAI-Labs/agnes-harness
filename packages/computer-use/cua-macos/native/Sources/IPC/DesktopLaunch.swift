// One authenticated work request. Reusing an independently started
// process never proves this request dispatched a launch.
final class LaunchAttempt {
  struct ReadbackFailure: Error { let binding: String }
  private var used = false
  private var verified: String?

  func open<T>(_ call: MethodCall, _ run: (() -> Void) throws -> T) throws -> T {
    guard !used, let binding = call.launchBinding else { throw Refusal.stale }
    used = true
    var dispatched = false
    do {
      let result = try run { dispatched = true }
      if dispatched { verified = binding }
      return result
    } catch {
      if dispatched && (error as? Refusal) != .cleanupFailed { throw Refusal.unconfirmed }
      throw error
    }
  }

  func failure(_ error: Error) -> ReadbackFailure? {
    guard let verified, (error as? Refusal) != .cleanupFailed else { return nil }
    return ReadbackFailure(binding: verified)
  }
}

#if DEBUG || AGH_RELEASE
  import AppKit
  import CryptoKit

  // A launch approval never grants AX authority over a different process.
  // Only the work lane touches this state. The control lane can interrupt dispatch.
  final class DesktopLaunch {
    struct NotRunning: Error {}
    let installation: DesktopInstallation
    let app: String
    private let intent: DesktopOffer.LaunchIntent
    private var pipe: FileHandle?
    let selected: ProcessRef?
    init(_ installation: DesktopInstallation, intent: DesktopOffer.LaunchIntent, pipe: FileHandle,
         selected: ProcessRef? = nil, appRef: String = ref()) {
      self.app = appRef
      self.selected = selected
      self.installation = installation
      self.intent = intent
      self.pipe = pipe
    }

    struct Workspace {
      var installed: () throws -> Void = { _ = try InstalledApp().current() }
      var available: () -> Bool = { desktopAvailable() && Permissions.accessibilityGranted }
      var open: (DesktopInstallation, DesktopInstallation.Request, ContinuousClock.Instant,
                 () -> Void, () throws -> Void) throws -> ProcessRef = {
        try $0.open($1, deadline: $2, onDispatch: $3, checkSession: $4)
      }
    }

    func openMethod(_ call: MethodCall, lease: String, fence: SessionFence,
      deadline: ContinuousClock.Instant, check: () throws -> Void,
      attempt: LaunchAttempt = LaunchAttempt(), workspace: Workspace = Workspace(), confirm: (DesktopPeer) throws -> Void) throws -> ProcessRef {
      let launch = call.kind == .launchApp
      guard launch || (call.kind == .getApp && selected == nil), let pipe else { throw Refusal.stale }
      self.pipe = nil
      defer { try? pipe.close() }
      let activity = fence.activity
      let bytes = try DesktopApproval.decision(pipe, timeout: 2000)
      let acceptsFocus = try intent.verify(bytes, operation: sha(Data(call.operation.utf8)), newInstance: launch, confirm: confirm)
      if let selected { _ = try selected.validate() }
      else { try installation.checkForOpen() }
      try check()
      try demand(workspace.available() && .now < deadline)
      try workspace.installed()
      let request: DesktopInstallation.Request = launch ? .newInstance(selected: selected)
        : (acceptsFocus ? .allowSelfActivation : .ensureRunning)
      return try fence.dispatch(lease, epoch: call.epoch, action: call.operation, activity: activity) {
        try attempt.open(call) { dispatch in
          try workspace.open(installation, request, deadline, dispatch) {
            try demand(workspace.available() && .now < deadline)
            try check()
            try fence.checkDispatch(lease, epoch: call.epoch, action: call.operation, activity: activity)
          }
        }
      }
    }
  }
#endif
