#if DEBUG || AGH_RELEASE
  import AppKit
  import CryptoKit
  import MacPrivateAPI

  // Only the request shape is stable across scheduling and readback. The
  // grants themselves must be queried again at each checkpoint.
  struct MethodAccess {
    private let needsScreen: Bool

    init(_ method: CUAProtocol.Method, _ params: Object) {
      switch method {
      case .screenshot: needsScreen = true
      case .wait:
        needsScreen = params["condition"] as? String == "pixels" || params["source"] as? String == "pixels"
      case .click, .mouseMove, .drag, .scroll:
        needsScreen = params["relative"] as? Bool != true && (params["x"] != nil || params["fromX"] != nil)
      default: needsScreen = false
      }
    }

    func permits(accessibility: Bool, screen: @autoclosure () -> Bool) -> Bool {
      accessibility && (!needsScreen || screen())
    }
  }

  /// A connection can own one live lease. Control invalidates it through
  /// SessionFence independently of the serial work lane.
  struct WorkSession {
    let config: DiagnosticSession.Bootstrap
    let connection: String
    let key: SymmetricKey
    let fence: SessionFence
    let context: ConnectionContext?
    let arbiter: InputArbiter?
    let desktopPID: pid_t?
    let selected: ProcessRef?
    let selectedAppRef: String?
    let pending: DesktopLaunch?
    let sample, model, authorizedDesktop, clipboard: Bool
    private(set) var owner: [String]?
    private(set) var lease: String?
    private(set) var desktop: Desktop?
    private(set) var grant: Int?
    private(set) var step = false
    private(set) var operations = OperationLedger()

    mutating func handle(_ h: Object, _ p: Object, ticket: RequestScheduler.Ticket?) throws -> Object {
      let start = ticket?.received ?? .now
      var entered = false
      var keepShowPreflight = false
      defer {
        // Include queue refusals and launch paths that never reach Desktop.
        if !keepShowPreflight { desktop?.showPreflights.retire() }
        if let context, let ticket {
          if entered { context.scheduler.leave(ticket, isolated: fence.keys.blocked) }
          else { context.scheduler.discard(ticket) }
        }
      }
      let limit = start + .milliseconds(try h.number("timeoutMs"))
      let call: MethodCall?
      if h["method"] as? String == "operate" {
        let id = try h.string("leaseId")
        guard id == lease else { throw Refusal.controlLost }
        let request = try MethodCall(p, connection: connection, lease: id, key: key,
          fieldWrite: desktop?.fieldWrite?.operation)
        try fence.check(id, request.epoch)
        try operations.consume(request.operation)
        if let grant { try demand(grant == request.grant) }
        try context?.verifyGrant(request.grant)
        grant = request.grant
        call = request
      } else { call = nil }
      let invocation = call.flatMap(AXInvocation.init)
      let trace = call.map { InputDiagnostic($0, invocation: invocation) }
      let launch = call?.launchBinding == nil ? nil : LaunchAttempt()
      do {
        // Only a verified release may bypass the scheduler's input pin.
        if let ticket, let context, call?.releasesInput != true {
          _ = try context.scheduler.enter(ticket, deadline: limit)
          entered = true
        }
        trace?.stage = .beforeSend
        try context?.touch()
        guard let call, let lease else { return try open(p) }
        guard let arbiter else { throw Refusal.forbidden }
        let required = MethodAccess(call.kind, call.params)
        let check = { [context, fence] in
          try Task.checkCancellation()
          try fence.check(lease, call.epoch)
          try context?.verifyGrant(call.grant)
          try arbiter.check()
          let ax = Permissions.accessibilityGranted
          guard required.permits(accessibility: ax, screen: CGPreflightScreenCaptureAccess()) else {
            if !ax { fence.invalidate() }
            throw AXPermissionDenied()
          }
          guard .now < limit else { throw Refusal.unavailable }
        }
        try check()
        context?.acquireFeedback(h, payload: p, fence: fence)
        if call.sample {
          #if DEBUG
            try demand(sample && !authorizedDesktop && (!step || (desktopPID != nil && config.sampleReview != nil)))
          #else
            throw Refusal.forbidden
          #endif
        }
        let admission = ticket.flatMap { ticket in
          context.map { context in
            WindowAdmission(trace: trace, scheduler: context.scheduler, ticket: ticket,
              deadline: limit) { [fence] in
                try check()
                context.acquireFeedback(h, payload: p, fence: fence)
              }
          }
        }
        let stateBytes: Int?
        if call.kind == .getState {
          stateBytes = try AuthenticatedLane.resultByteLimit(
            requestID: h.string("requestId"), sequence: h.number("seq"))
        } else { stateBytes = nil }
        let value = try AXInvocation.$current.withValue(invocation) {
          try StatePages.$textByteLimit.withValue(call.stateBytes) {
            try AXMessaging.$deadline.withValue(limit) {
              try execute(call, lease: lease, deadline: limit, launch: launch, tracker: arbiter.tracker,
                admission: admission, stateBytes: stateBytes, check: check)
            }
          }
        }
        // A projected page only grants references if the final delivery checks succeed.
        var accepted = false
        defer {
          if !accepted, call.kind == .getState, let target = call.params["windowId"] as? String {
            desktop?.evidence.discard(target)
          }
        }
        do { try check() } catch {
          // Keep cancellation and cleanup distinct after an observed AX return.
          if case .returned = invocation?.defaultState { throw error }
          if (value as? Object)?["dispatched"] as? Bool == true { throw Refusal.unconfirmed }
          throw error
        }
        try call.validateReply(value)
        let payload = try invocation?.payload(value) ?? ["result": value]
        let size = try JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes]).count
        let largeScreenshot = authorizedDesktop && call.kind == .screenshot && !call.history && !call.sample
        guard size < (largeScreenshot ? 3 * 1024 * 1024 : 190 * 1024) else { throw Refusal.unavailable }
        // App and metadata-only results have no tree rows to split across pages.
        if let stateBytes {
          guard try StatePages.Size(value).fits(wireLimit: stateBytes, textLimit: call.stateBytes)
          else { throw Refusal.unavailable }
        }
        accepted = true
        keepShowPreflight = call.kind == .listWindows
        trace?.record(dispatched: (value as? Object)?["dispatched"] as? Bool)
        return payload
      } catch {
        if let failure = launch?.failure(error) {
          trace?.record(error: failure)
          throw failure
        }
        if let failure = invocation?.failure(error) {
          trace?.record(error: failure)
          throw failure
        }
        trace?.record(error: error)
        throw error
      }
    }

    // Application selection belongs to the lease, before any AX operation.
    // Launching another instance must never transfer the existing selection.
    private mutating func execute(
      _ call: MethodCall, lease: String, deadline: ContinuousClock.Instant,
      launch: LaunchAttempt?, tracker: ActivityTracker, admission: WindowAdmission?, stateBytes: Int?,
      check: @escaping () throws -> Void
    ) throws -> Any {
      if call.kind == .launchApp || (call.kind == .getApp && desktop == nil) {
        guard let pending, let launch, authorizedDesktop, !sample else { throw Refusal.forbidden }
        if call.kind == .launchApp {
          guard let desktop else { throw Refusal.stale }
          try demand(try call.params.string("appHandle") == desktop.instance)
        } else {
          let selector = try call.params.string("selector")
          var matches = selector == pending.app
          if !matches, let selected = pending.selected {
            matches = selector == selected.bundle || selector == String(selected.pid)
              || selector == selected.location.path
              || URL(fileURLWithPath: selector).resolvingSymlinksInPath().path
                == selected.location.path
            if !matches, let name = try? selected.validate().localizedName {
              matches = selector.lowercased() == name.lowercased()
            }
          }
          if !matches {
            let installed = pending.installation
            let needle = selector.lowercased()
            matches = installed.app.bundle.lowercased() == needle
              || installed.app.name.lowercased() == needle
              || installed.app.alternateName?.lowercased() == needle
              || selector == installed.path
              || URL(fileURLWithPath: selector).resolvingSymlinksInPath().path == installed.path
          }
          try demand(matches)
        }
        let process = try pending.openMethod(call, lease: lease, fence: fence, deadline: deadline,
          check: check, attempt: launch) { peer in
            try check()
            guard try peer.confirm() == desktopPID else { throw Refusal.forbidden }
          }
        if call.kind == .launchApp { return ["dispatched": true] }
        desktop = try makeDesktop(process)
      }
      guard let desktop else { throw Refusal.stale }
      return try desktop.operate(call, lease: lease, deadline: deadline, admission: admission,
        tracker: tracker, stateBytes: stateBytes, check: check)
    }

    private func makeDesktop(_ process: ProcessRef) throws -> Desktop {
      let target = try Desktop(process: process, ownedSample: sample, access: fence, model: model,
        authorizedDesktop: authorizedDesktop, clipboard: clipboard, sampleStep: sample && step,
        stepKeys: step, app: pending?.app ?? selectedAppRef ?? "selected",
        nativeAcceptance: authorizedDesktop && !sample ? PrivateAcceptance.windowIdentity() : nil)
      try context?.watchTarget(process.pid, launched: process.launched)
      return target
    }

    private mutating func open(_ p: Object) throws -> Object {
      try p.fields([
        "actor", "profile", "generation", "device", "desktop", "rootId", "session", "lane",
        "toolUseId", "cancelEpoch", "definitionFingerprint", "permissionMode",
      ])
      try demand(p["device"] as? String == config.device && p["desktop"] as? String == config.desktop)
      if pending != nil { try demand(lease == nil) }
      let id = ref()
      let epoch = try p.number("cancelEpoch")
      let principal = try [
        "actor", "profile", "generation", "rootId", "session", "lane",
        "definitionFingerprint", "permissionMode",
      ].map { try p.string($0) }
      let mode = try p.string("permissionMode")
      try demand(mode == "app" || mode == "step")
      try context?.verifyMode(mode)
      guard owner == nil || owner == principal else { throw LeaseBusy() }
      try arbiter?.check()
      try fence.open(id, epoch)
      var opened = false
      defer { if !opened { _ = try? fence.stop(id, epoch: nil) } }
      owner = principal
      step = mode == "step"
      desktop = try selected.map(makeDesktop)
      grant = nil
      lease = id
      context?.opened()
      if let arbiter, let desktopPID, desktopPID != selected?.pid,
        pending != nil || context != nil || step
      {
        DispatchQueue.main.sync { arbiter.monitor(desktopPID, lease: id) }
      }
      opened = true
      return ["id": id, "epoch": epoch, "connection": connection, "ttlMs": 15000]
    }
  }
#endif
