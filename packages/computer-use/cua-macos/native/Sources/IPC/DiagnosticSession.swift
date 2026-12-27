#if DEBUG || AGH_RELEASE
  import AppKit
  import CUADomain
  import CUAPresentation
  import Darwin
  import Foundation

  /// Serializes encrypted work replies and visual events on one connection lane.
  private final class WorkFrameWriter {
    private let lane: AuthenticatedLane
    private let file: FileHandle
    private let lock = NSLock()

    init(lane: AuthenticatedLane, file: FileHandle) {
      self.lane = lane
      self.file = file
    }

    func send(_ data: Data) throws {
      try lock.withLock {
        try file.write(contentsOf: lane.seal(data))
      }
    }
  }

  private final class VisualEventWriter {
    private let writer: WorkFrameWriter
    private let lock = NSLock()
    private var streamSeq = 0

    init(writer: WorkFrameWriter) { self.writer = writer }

    func send(_ action: VisualFeedbackAction) {
      lock.withLock {
        streamSeq += 1
        let frame: Object = [
          "kind": "event", "streamSeq": streamSeq, "epoch": 0, "topic": "visual",
          "payload": action.jsonObject,
        ]
        guard let data = try? JSONSerialization.data(
          withJSONObject: frame, options: [.withoutEscapingSlashes])
        else { return }
        try? writer.send(data)
      }
    }
  }

  // Private Host pipes only. The diagnostic mode has no app or desktop authority.
  public enum DiagnosticSession {
    private typealias Object = [String: Any]
    public struct Bootstrap: Decodable {
      struct SampleReview: Decodable {
        let socket: String
        let challenge: Data
      }
      let desktopControl: DesktopControl.Stamp?
      let approvalExpiresAt: Int?
      func bindControl() throws -> DesktopControl {
        guard let desktopControl else { throw Refusal.stale }
        return try DesktopControl(loginPath: LoginLock.loginPath(), expected: desktopControl)
      }
      let sampleReview: SampleReview?
      let secret: Data
      let arch, device, desktop, helperBuild, manifestDigest, contractSha256: String
    }

    // Each slice has its own authenticated lane sequence. The RPC sequence
    // stays constant until the ordinary result containing the final suffix.
    static func sendReply(_ reply: [String: Any], send: (Data) throws -> Void) throws {
      func emit(_ object: Object) throws {
        try send(JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]))
      }
      // A 128 KiB history PNG still fits as one reply after Base64 encoding.
      let size = 160 * 1024
      guard var payload = reply["payload"] as? Object,
        var result = payload["result"] as? Object, result["mimeType"] as? String == "image/png",
        let data = result["data"] as? String, data.utf8.count > 176 * 1024
      else { return try emit(reply) }
      var response = reply
      var bytes = data.utf8[...]
      var index = 0
      while bytes.count > size {
        let slice = String(decoding: bytes.prefix(size), as: UTF8.self)
        response["payload"] = ["result": ["screenshotPart": slice, "index": index] as Object]
        try emit(response)
        bytes = bytes.dropFirst(size)
        index += 1
      }
      result["data"] = String(decoding: bytes, as: UTF8.self)
      payload["result"] = result
      response["payload"] = payload
      try emit(response)
    }

    static func failureCode(_ error: Error) -> String {
      switch error {
      case let hover as AXHoverUnavailable: return hover.code
      case is WindowDiscovery.NoExposedWindow: return "WINDOW_NOT_EXPOSED"
      case is CaptureLimit: return "CAPTURE_LIMIT"
      case is CaptureTimeout: return "TIMEOUT"
      case is CaptureBusy: return "RESOURCE_BUSY"
      case is CaptureEncodingFailure: return "ENCODE_FAILED"
      case let failure as CaptureProviderFailure:
        return failure.stage == .enumeration ? "CAPTURE_ENUMERATION_FAILED" : "CAPTURE_FAILED"
      case is WindowUnavailable: return "WINDOW_UNAVAILABLE"
      case is WindowChanged: return "WINDOW_CHANGED"
      case is SnapshotStale: return "STALE_SNAPSHOT"
      case is BackgroundRestoreUnavailable: return "BACKGROUND_RESTORE_UNAVAILABLE"
      case is DesktopLaunch.NotRunning: return "NOT_RUNNING"
      case is RequestScheduler.Timeout: return "DESKTOP_QUEUE_TIMEOUT"
      case is LeaseBusy: return "RESOURCE_BUSY"
      case is UserBusy, is InputYield: return "USER_BUSY"
      case is AXPermissionDenied, is WindowRecovery.AutomationRequired: return "PERMISSION_REQUIRED"
      case is CancellationError: return "CANCELLED"
      case Refusal.cleanupFailed: return "CLEANUP_FAILED"
      case Refusal.unconfirmed: return "UNKNOWN_OUTCOME"
      case Refusal.stale: return "STALE_TARGET"
      case Refusal.controlLost: return "CONTROL_LOST"
      case Refusal.invalidRequest: return "INVALID_REQUEST"
      case Refusal.ambiguous, is TextMatchFailure: return "AMBIGUOUS"
      case Refusal.forbidden: return "DENIED"
      default: return "UNAVAILABLE"
      }
    }

    static func failureFields(
      _ error: Error, method: String, verifiedCall: () throws -> MethodCall
    ) -> [String: Any] {
      var fields: Object = [
        "ok": false, "phase": method, "retryableRead": false, "code": failureCode(error),
      ]
      if let failure = error as? LaunchAttempt.ReadbackFailure {
        fields["code"] = "UNKNOWN_OUTCOME"
        guard method == "operate", let call = try? verifiedCall(),
          call.launchBinding == failure.binding else { return fields }
        fields["code"] = "READBACK_FAILED"
        return fields
      }
      if let failure = error as? AXInvocation.Failure {
        fields["code"] = "UNKNOWN_OUTCOME"
        guard method == "operate", let call = try? verifiedCall(),
          AXInvocation.Binding(call) == failure.binding else { return fields }
        fields["code"] = failure.code
        if let status = failure.status { fields["axCode"] = status }
        return fields
      }
      // Only typed pre-dispatch failures can attest to an unsent write.
      // Authenticate the original request again before attaching a detail.
      if let stale = error as? ShowPreflightStale {
        fields["code"] = "UNKNOWN_OUTCOME"
        guard method == "operate", let call = try? verifiedCall(), stale.matches(call) else { return fields }
        fields["code"] = "STALE_TARGET"
        fields["detail"] = "SHOW_PREFLIGHT_STALE"
      } else if error is BackgroundRestoreUnavailable {
        guard method == "operate", let call = try? verifiedCall(), call.kind == .show else {
          fields["code"] = "UNAVAILABLE"
          return fields
        }
      } else if error is WindowChanged || error is SnapshotStale || error is WindowUnavailable {
        guard method == "operate", let call = try? verifiedCall(),
          call.kind == .screenshot
            || [.click, .mouseMove, .drag, .scroll].contains(call.kind)
        else {
          fields["code"] = "UNAVAILABLE"
          return fields
        }
      } else if let hover = error as? AXHoverUnavailable {
        guard method == "operate", let call = try? verifiedCall(),
          call.kind == .mouseMove, call.semanticHover
        else {
          fields["code"] = "UNAVAILABLE"
          return fields
        }
        fields["detail"] = hover.detail
      } else if let match = error as? TextMatchFailure,
        method == "operate", let call = try? verifiedCall(), call.kind == .selectText {
        fields["detail"] = match.rawValue
      }
      return fields
    }

    private static func read(_ file: FileHandle, count: Int) throws -> Data {
      var bytes = Data()
      while bytes.count < count {
        guard let part = try file.read(upToCount: count - bytes.count), !part.isEmpty else {
          throw Refusal.unavailable
        }
        bytes.append(part)
      }
      return bytes
    }

    private static func packet(_ file: FileHandle) throws -> Data {
      let size = try read(file, count: 4).reduce(0) { $0 * 256 + Int($1) }
      guard (1...262144).contains(size) else { throw Refusal.forbidden }
      return try read(file, count: size)
    }

    private static func reply(_ response: Object, _ payload: Object) throws {
      var frame = response
      frame["payload"] = payload
      let bytes = try JSONSerialization.data(withJSONObject: frame)
      try IndependentLaunch.file(1).write(
        contentsOf:
          withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { Data($0) } + bytes)
    }

    static func readBootstrap(_ initial: FileHandle, sample: Bool = false, shared: Bool = false) throws -> Bootstrap {
      defer { try? initial.close() }
      let bytes = try packet(initial)
      var optional: Set<String> = ["desktopControl"]
      if shared && !sample { optional.insert("approvalExpiresAt") }
      #if DEBUG && !AGH_RELEASE
        if sample { optional.insert("sampleReview") }
      #endif
      let object = try Wire.object(bytes)
      try object.fields([
        "platform", "protocol", "arch", "device", "desktop", "helperBuild", "manifestDigest",
        "contractSha256", "secret",
      ], optional)
      try demand(try object.number("protocol") == Wire.version && object["platform"] as? String == "darwin")
      if object["approvalExpiresAt"] != nil {
        try demand(try object.number("approvalExpiresAt") > Int(Date().timeIntervalSince1970 * 1000))
      }
      if let stamp = object["desktopControl"] {
        guard let fields = stamp as? Object else { throw Refusal.forbidden }
        try fields.fields(["instance", "controlEpoch"])
      }
      if let review = object["sampleReview"] {
        guard let fields = review as? Object else { throw Refusal.forbidden }
        try fields.fields(["socket", "challenge"])
      }
      let config = try JSONDecoder().decode(Bootstrap.self, from: bytes)
      #if AGH_LOCAL_SIGNED
        try demand(config.secret.count == 32 && config.helperBuild.hasSuffix("+local"))
      #elseif AGH_RELEASE
        try demand(config.secret.count == 32 && config.helperBuild.hasSuffix("+release"))
      #else
        try demand(config.secret.count == 32 && config.helperBuild.hasSuffix("+debug"))
      #endif
      return config
    }
    public static func run(
      target: NSRunningApplication? = nil, sample: Bool = false, bootstrap: Bootstrap? = nil,
      model: Bool = false, authorizedDesktop: Bool = false
    ) throws {
      let config = try bootstrap ?? readBootstrap(IndependentLaunch.file(4), sample: sample)
      var desktopPID: pid_t?
      if let review = config.sampleReview {
        try demand(sample && target != nil && !model && !authorizedDesktop)
        // Never accept a PID from the Host. Redeem this session's one-use
        // challenge with the same OS peer validation as Desktop selection.
        desktopPID = try DesktopPeer(path: review.socket, signature: review.challenge).confirm(sample: true)
      }
      try serve(reservation: nil, desktopPID: desktopPID, target: target, sample: sample,
        bootstrap: config, model: model, authorizedDesktop: authorizedDesktop, pending: nil)
    }

    static func serve(
      reservation: LoginLock?, desktopPID: pid_t?, target: NSRunningApplication?,
      sample: Bool = false, bootstrap: Bootstrap?, model: Bool, authorizedDesktop: Bool,
      pending: DesktopLaunch?, clipboard: Bool = false, context: ConnectionContext? = nil,
      selectedAppRef: String? = nil
    ) throws {
      try demand(pending == nil || (authorizedDesktop && model && !sample && target?.processIdentifier == pending?.selected?.pid))
      let control = IndependentLaunch.file(3)
      let config = try bootstrap ?? readBootstrap(IndependentLaunch.file(4))
      let desktopControl = try reservation != nil || target != nil || pending != nil
        ? config.bindControl() : nil
      let fence = SessionFence(desktopControl: desktopControl, appMode: context?.appMode == true,
        windowActivity: context == nil ? nil : WindowActivity())
      if let context {
        try demand(ConnectionContext.current === context && desktopPID != nil && authorizedDesktop)
        try context.protect(fence)
      } else {
        IndependentLaunch.protect(fence)
      }
      let emergency = desktopControl?.watch {
        if let context { context.cancel(); return }
        fence.invalidate()
        fence.keys.drain()
        _exit(77)
      }
      defer { emergency?.cancel() }
      let first = try packet(IndependentLaunch.file(0))
      let (header, hello, response) = try Wire.request(first, 1)
      guard let connection = header["connection"] as? String, connection.count == 64,
        header["method"] as? String == "hello", hello["role"] as? String == "execution",
        hello["min"] as? Int == Wire.version, hello["max"] as? Int == Wire.version,
        hello["helperBuild"] as? String == config.helperBuild,
        hello["manifestDigest"] as? String == config.manifestDigest,
        hello["contractSha256"] as? String == config.contractSha256
      else { throw Refusal.forbidden }
      var rng = SystemRandomNumberGenerator()
      let challenge = (0..<32).map { _ in
        String(format: "%02x", UInt8.random(in: 0...255, using: &rng))
      }.joined()
      let pairing = try Pairing(
        secret: config.secret, firstHello: first, challenge: challenge,
        arch: config.arch, device: config.device, desktop: config.desktop)
      try reply(response, ["challenge": challenge, "proof": pairing.helperProof])
      let (second, answer, ready) = try Wire.request(packet(IndependentLaunch.file(0)), 2)
      guard second["connection"] as? String == connection, second["method"] as? String == "hello",
        let proof = answer["proof"] as? String, proof.utf8.count == 64,
        proof.allSatisfy({ $0.isASCII && $0.isHexDigit })
      else { throw Refusal.forbidden }
      var mac = Data()
      for offset in stride(from: 0, to: 64, by: 2) {
        guard let byte = UInt8(proof.dropFirst(offset).prefix(2), radix: 16) else {
          throw Refusal.forbidden
        }
        mac.append(byte)
      }
      let session = try pairing.finish(hostProof: mac)
      try context?.receiveTimeout(0, seconds: 0)
      defer {
        session.work.close()
      }

      let terminate = NotificationCenter.default.addObserver(
        forName: NSApplication.willTerminateNotification, object: nil, queue: nil
      ) { _ in
        fence.invalidate()
        fence.keys.drain()
      }
      defer { NotificationCenter.default.removeObserver(terminate) }
      if model, let reservation { fence.protect(reservation.marker) }
      let watchdog = DispatchSource.makeTimerSource(queue: .global(qos: .userInteractive))
      watchdog.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1))
      watchdog.setEventHandler {
        guard fence.expired || context?.expired == true else { return }
        if let context { context.cancel(); return }
        fence.invalidate()
        fence.keys.drain()
        exit(0)
      }
      watchdog.resume()
      defer { watchdog.cancel() }
      let arbiter: InputArbiter? =
        try target == nil && pending == nil
        ? nil : DispatchQueue.main.sync { try InputArbiter(fence, holding: reservation) }
      defer {
        fence.invalidate()
        fence.keys.drain()
        withExtendedLifetime(arbiter) {}
      }
      try reply(ready, ["proof": session.ready])
      let workWriter = WorkFrameWriter(lane: session.work, file: IndependentLaunch.file(1))
      let visualWriter = context.map { _ in VisualEventWriter(writer: workWriter) }
      if let context, let visualWriter {
        VisualCoordinator.shared.register(connection: context.connectionId) { action in
          visualWriter.send(action)
        }
      }
      defer {
        if let context, visualWriter != nil {
          VisualCoordinator.shared.unregister(connection: context.connectionId)
        }
      }
      let selected = target.flatMap(ProcessRef.init)
      if target != nil && selected == nil { throw Refusal.unavailable }
      let controlDone = DispatchGroup()
      controlDone.enter()
      defer {
        if let context {
          context.cancel()
          controlDone.wait()
        }
      }
      DispatchQueue.global(qos: .userInteractive).async {
        defer {
          session.control.close()
          controlDone.leave()
        }
        do {
          var seq = 0
          while true {
            let record = try session.control.open(packet(control))
            seq += 1
            let (h, p, base) = try Wire.request(record, seq)
            try demand(h["connection"] as? String == connection)
            var result = base
            switch try h.string("method") {
            case "ping":
              try p.fields([])
              try fence.heartbeat()
              result["payload"] = Object()
            case "turn.begin", "turn.end", "feedback.preference", "feedback.keepAlive":
              guard let context else { throw Refusal.forbidden }
              try fence.check(h.string("leaseId"))
              if h["method"] as? String == "turn.end" { try demand(fence.held.releaseAll()) }
              try context.feedback(h.string("method"), p)
              result["payload"] = Object()
            case "cancel", "revoke":
              try p.fields(["leaseId", "epoch"], ["actionId"])
              let id = try h.string("leaseId")
              try demand(p["leaseId"] as? String == id)
              result.removeValue(forKey: "ok")
              result["kind"] = "cancelAck"
              result["result"] = try fence.stop(id, epoch: p.number("epoch"))
              context?.cancelWork()
              DispatchQueue.main.async { arbiter?.stopMonitoring(id) }
            case "close":
              try p.fields([])
              let id = try h.string("leaseId")
              let receipt = try fence.stop(id, epoch: nil)
              context?.cancelWork()
              result["payload"] = receipt
              DispatchQueue.main.async { arbiter?.stopMonitoring(id) }
            default: throw Refusal.forbidden
            }
            try control.write(
              contentsOf: session.control.seal(JSONSerialization.data(withJSONObject: result)))
            if h["method"] as? String == "close", let receipt = result["payload"] as? Object {
              context?.closed(receipt)
            }
          }
        } catch {
          if let context { context.cancel(); return }
          fence.invalidate()
          fence.keys.drain()
          IndependentLaunch.complete()
          exit(0)
        }
      }
      var work = WorkSession(config: config, connection: connection, key: pairing.key,
        fence: fence, context: context, arbiter: arbiter, desktopPID: desktopPID, selected: selected,
        selectedAppRef: selectedAppRef, pending: pending, sample: sample, model: model,
        authorizedDesktop: authorizedDesktop, clipboard: clipboard)
      var seq = 0
      context?.readWork(packet)
      while true {
        let received = try context?.nextWork()
        let bytes = try received?.0 ?? packet(IndependentLaunch.file(0))
        seq += 1
        let (header, payload, base) = try Wire.request(session.work.open(bytes), seq)
        try demand(header["connection"] as? String == connection)
        let method = try header.string("method")
        try demand(method == "open" || method == "operate")
        var result = base
        do {
          result["payload"] = try work.handle(header, payload, ticket: received?.1)
        } catch {
          result.removeValue(forKey: "payload")
          let fields = failureFields(error, method: method) {
            try MethodCall(payload, connection: connection, lease: header.string("leaseId"), key: pairing.key)
          }
          result.merge(fields) { _, value in value }
        }
        result["seq"] = seq
        try sendReply(result, send: workWriter.send)
      }
    }
  }
#endif
