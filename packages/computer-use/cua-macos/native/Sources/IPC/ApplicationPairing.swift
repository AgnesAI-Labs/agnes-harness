#if DEBUG && !AGH_RELEASE
  import AppKit

  // Local human verification only. No model session, cached grant, or unattended mode.
  public enum ApplicationPairing {
    struct Request: Decodable {
      let stamp: DesktopControl.Stamp
      let code: String
      struct Params: Decodable { let query: String? }
      let method: ApplicationAction
      let params: Params
      var query: String? { params.query }

      static func read(_ bytes: Data) throws -> Self {
        let fields = try Wire.object(bytes)
        try fields.fields(["v", "method", "params", "stamp", "code"])
        try demand(try fields.number("v") == 2)
        let request = try JSONDecoder().decode(Self.self, from: bytes)
        let params = try fields.object("params")
        try params.fields(request.method == .list ? [] : ["query"])
        try fields.object("stamp").fields(["instance", "controlEpoch"])
        try demand(request.code.utf8.count == 8 && request.code.allSatisfy { $0.isASCII && $0.isHexDigit })
        if request.method != .list { _ = try params.string("query") }
        return request
      }

      // Debug-only exact lookup. Never return a control handle or enumerate
      // other applications through this path.
      func lookup(in rows: [ApplicationTarget]) throws -> Object? {
        guard method == .find else { return nil }
        guard let query else { throw Refusal.invalidRequest }
        let target = try ApplicationTarget.select(query, in: rows)
        try target.validate()
        return ["code": "OK", "app": try target.summary()]
      }

      func review(target: ApplicationTarget?, parent: pid_t, resume: Bool) throws {
        let purpose: String
        switch method {
        case .list: purpose = "披露正在运行的应用列表"
        case .find: throw Refusal.invalidRequest
        case .open: purpose = "复用或后台启动应用"
        case .new: purpose = "单独启动一个新实例（可能产生额外进程）"
        case .activate: purpose = "切换前台应用"
        case .hide: purpose = "隐藏整个应用"
        case .restore: purpose = "取消隐藏应用"
        case .quit: purpose = "请求正常退出整个应用（所有窗口，可能提示保存）"
        }
        let alert = NSAlert()
        alert.messageText = "允许一次\(purpose)？"
        var details = ["请核对终端配对码 \(code) · 客户端 PID \(parent)"]
        if resume { details.append("此操作将重新允许一次控制。") }
        if let target {
          _ = try target.summary()
          details.append("\(target.app.name) · \(target.app.bundle)")
          details.append("签名者 · \(short(target.app.publisher).isEmpty ? "未验证" : short(target.app.publisher))")
          if let process = target.process { details.append("进程 PID \(process.pid)") }
        } else if let query {
          details.append("仅返回查询错误 · \(short(query))")
        }
        details.append("仅向本机客户端提供应用名、Bundle ID 和实例状态。请勿选择含敏感数据的应用。")
        alert.informativeText = details.joined(separator: "\n")
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "允许一次")
        let timer = Timer(timeInterval: 60, repeats: false) { _ in
          if NSApp.modalWindow === alert.window { NSApp.abortModal() }
        }
        RunLoop.main.add(timer, forMode: .modalPanel)
        defer { timer.invalidate() }
        NSApp.activate()
        guard alert.runModal() == .alertSecondButtonReturn else { throw CancellationError() }
      }
    }

    private static func finish(_ request: Request, _ result: Object) -> Never {
      var result = result
      result["v"] = 2
      result["method"] = request.method.rawValue
      guard let data = try? JSONSerialization.data(withJSONObject: result) else { exit(77) }
      IndependentLaunch.file(1).write(data)
      IndependentLaunch.complete()
      exit(0)
    }

    public static func run() throws {
      let parent = IndependentLaunch.host
      let helper = try InstalledApp()
      _ = try helper.current()
      let input = try IndependentLaunch.file(0).read(upToCount: 4097) ?? Data()
      try demand(input.count <= 4096)
      let request = try Request.read(input)
      let control = try DesktopControl(loginPath: LoginLock.loginPath(), expected: request.stamp)
      func check() throws {
        try demand(parent > 1 && parent == IndependentLaunch.host && desktopAvailable() && Permissions.probe().ready
          && control.current && CGDisplayIsAsleep(CGMainDisplayID()) == 0)
      }
      try check()
      let app = NSApplication.shared
      app.setActivationPolicy(.accessory)
      app.finishLaunching()
      let watch = control.watch { _exit(77) }
      defer { watch.cancel() }
      // Do not acquire input ownership, consume resume evidence or show UI
      // for a single read. Recheck the verified peer before publication.
      if request.method == .find {
        let result: Object
        do {
          let rows = try ApplicationTarget.catalog(runningOnly: false)
          guard let row = try request.lookup(in: rows) else { throw Refusal.invalidRequest }
          result = row
        } catch is ApplicationTarget.Missing { result = ["code": "APP_NOT_FOUND"] }
        catch { result = ["code": DiagnosticSession.failureCode(error)] }
        _ = try helper.current()
        try check()
        finish(request, result)
      }
      let pending = try LoginLock.pendingResume()
      let rows = try ApplicationTarget.catalog(runningOnly: request.method == .list)
      // List disclosure and every control request still require local confirmation.
      let selection = request.query.map { query in Result { try ApplicationTarget.select(query, in: rows) } }
      try check()
      do {
        try request.review(target: try? selection?.get(), parent: parent,
          resume: !pending.isEmpty || control.stamp.controlEpoch > 0)
      } catch is CancellationError { finish(request, ["code": "CANCELLED"]) }
      let activity = ActivityTracker.count()
      let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
      guard let button = item.button else { throw Refusal.unavailable }
      button.title = "停止控制"
      button.target = app
      button.action = #selector(NSApplication.terminate(_:))
      DispatchQueue.global().async {
        var sent = false
        do {
          let owner = try LoginLock()
          try owner.marker.validate(pending)
          let fence = SessionFence(desktopControl: control)
          IndependentLaunch.protect(fence)
          let arbiter = try InputArbiter(fence, holding: owner)
          let lease = ref(), action = ref(), epoch = control.stamp.controlEpoch
          try fence.open(lease, epoch)
          _ = try helper.current()
          try check()
          try arbiter.check()
          try fence.check(lease, epoch)
          var result: Object
          if let target = try selection?.get() {
            let deadline = ContinuousClock.now + .seconds(12)
            let idle = ContinuousClock.now + .milliseconds(1500)
            while !ActivityTracker.idle && .now < idle {
              try fence.checkInput(activity)
              Thread.sleep(forTimeInterval: 0.025)
            }
            result = try fence.dispatch(lease, epoch: epoch, action: action, activity: activity) {
              try request.method.perform(target, deadline: deadline, onDispatch: { sent = true }) {
                try check()
                try arbiter.check()
                try ActivityTracker.checkAppAction()
                try fence.checkDispatch(lease, epoch: epoch, action: action, activity: activity)
              }
            }
          } else {
            result = ["apps": try rows.map { try $0.summary() }]
          }
          try check()
          try arbiter.check()
          try fence.check(lease, epoch)
          result["code"] = "OK"
          finish(request, result)
        } catch is ApplicationTarget.Missing { finish(request, ["code": "APP_NOT_FOUND"]) }
        catch is LaunchReceipt.ExistingInstance { finish(request, ["code": "UNSUPPORTED"]) }
        catch { finish(request, ["code": sent ? "UNKNOWN_OUTCOME" : DiagnosticSession.failureCode(error)]) }
      }
      withExtendedLifetime(item) { app.run() }
    }
  }
#endif
