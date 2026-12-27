#if DEBUG || AGH_RELEASE
  import AppKit
  import ApplicationServices

  // Bind a local selection to either a kernel instance or one verified installation.
  // Neither the caller nor the query supplies a process identifier or a URL.
  struct ApplicationTarget {
    let app: DesktopOffer.App
    let process: ProcessRef?
    let installation: DesktopInstallation?

    init(_ process: ProcessRef) throws {
      self.process = process
      app = try DesktopApproval.describe(process)
      installation = nil
    }

    init(_ record: DesktopInstallation) {
      process = nil
      installation = record
      app = record.app
    }

    var catalogApp: DesktopOffer.App {
      var row = app
      row.binding = sha(Data("\(app.identity)|\(process?.pid ?? 0)|\(process?.launched ?? 0)".utf8))
      return row
    }

    // Keep the path outside DesktopOffer.App, whose encoding is signed for approval.
    struct CatalogEntry: Encodable {
      let app: DesktopOffer.App
      let path: String?
      let pid: Int32?
      private enum CodingKeys: CodingKey { case path, pid }

      func encode(to encoder: Encoder) throws {
        try app.encode(to: encoder)
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encodeIfPresent(path, forKey: .path)
        try fields.encodeIfPresent(pid, forKey: .pid)
      }
    }

    var catalogEntry: CatalogEntry {
      let path = process?.location.path ?? installation?.path
      let pid = process?.pid
      guard let path, path.lowercased().hasSuffix(".app"),
        path.rangeOfCharacter(from: .controlCharacters) == nil
      else { return CatalogEntry(app: catalogApp, path: nil, pid: pid) }
      return CatalogEntry(app: catalogApp, path: path, pid: pid)
    }

    static func catalog(runningOnly: Bool, query: String? = nil) throws -> [Self] {
      let running = NSWorkspace.shared.runningApplications
      var rows = try running.compactMap { app -> Self? in
        guard app.processIdentifier != getpid(), app.processIdentifier != IndependentLaunch.host,
          !short(app.localizedName).isEmpty, let process = ProcessRef(app) else { return nil }
        return try Self(process)
      }
      if !runningOnly {
        // An active copy only suppresses its own installation. Without a path,
        // conservatively exclude every installation of that bundle.
        let paths = Set(running.compactMap { $0.bundleURL?.resolvingSymlinksInPath().path })
        let unresolved = Set(running.compactMap { $0.bundleURL == nil ? $0.bundleIdentifier : nil })
        rows += DesktopInstallation.discover(limit: .max, active: unresolved,
          activePaths: paths, query: query).map(Self.init)
      }
      return rows
    }

    struct Missing: Error {}

    static func select(_ query: String, in rows: [Self]) throws -> Self {
      let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
      try demand(!needle.isEmpty && query.utf16.count <= 128 &&
        query.rangeOfCharacter(from: CharacterSet.controlCharacters.union(.newlines)
          .union(CharacterSet(charactersIn: "/:\\"))) == nil)
      let matches = rows.filter { row in
        [row.app.name, row.app.bundle, row.app.alternateName].contains { $0?.lowercased() == needle }
      }
      guard let match = matches.first else { throw Missing() }
      guard matches.count == 1 else { throw Refusal.ambiguous }
      return match
    }

    func validate() throws {
      if let process {
        guard try DesktopApproval.describe(process) == app else { throw Refusal.stale }
      } else if let installation {
        try installation.checkStopped()
      } else { throw Refusal.stale }
    }

    func summary() throws -> Object {
      try demand(!app.bundle.isEmpty && app.bundle.utf8.count <= 255 &&
        app.bundle.rangeOfCharacter(from: CharacterSet.controlCharacters.union(.newlines)) == nil)
      var row: Object = ["name": app.name, "bundle": app.bundle, "running": app.running,
        "identityStrength": app.strong ? "strong" : "weak"]
      if let process {
        let current = try process.validate()
        row["active"] = current.isActive && NSWorkspace.shared.frontmostApplication == current
        row["hidden"] = current.isHidden
        row["instance"] = sha(Data("\(app.identity)|\(process.pid)|\(process.launched)".utf8))
      }
      return row
    }
  }

  enum ApplicationAction: String, Decodable {
    case list, find, open, new, activate, hide, restore, quit

    func perform(
      _ target: ApplicationTarget, deadline: ContinuousClock.Instant,
      onDispatch: () -> Void, check: () throws -> Void
    ) throws -> Object {
      try check()
      guard .now < deadline else { throw Refusal.stale }
      try target.validate()
      guard target.app.strong else { throw Refusal.forbidden }
      if self == .new || (self == .open && target.process == nil) {
        let record: DesktopInstallation
        if let selected = target.process {
          record = try DesktopInstallation.selectedInstallation(selected)
          guard record.app.identity == target.app.identity else { throw Refusal.stale }
        } else if let installed = target.installation {
          record = installed
        } else { throw Refusal.stale }
        let process = try record.open(
          self == .new ? .newInstance(selected: target.process) : .ensureRunning,
          deadline: deadline, onDispatch: onDispatch, checkSession: check)
        return ["started": true, "app": try ApplicationTarget(process).summary()]
      }
      guard let process = target.process else { throw DesktopLaunch.NotRunning() }
      if self == .open {
        try check()
        return ["started": false, "app": try target.summary()]
      }
      try change(process, deadline: deadline, onDispatch: onDispatch, check: check)
      if self == .quit { return ["terminated": true] }
      let row = try target.summary()
      let key = self == .activate ? "active" : "hidden"
      guard row[key] as? Bool == (self != .restore) else { throw Refusal.unconfirmed }
      return ["app": row]
    }

    // An AppKit acknowledgement alone does not confirm focus, visibility, or exit.
    func change(
      _ process: ProcessRef, deadline: ContinuousClock.Instant,
      onDispatch: () -> Void, check: () throws -> Void
    ) throws {
      try demand([.activate, .hide, .restore, .quit].contains(self))
      let app = try process.validate()
      let workspace = NSWorkspace.shared
      let front = workspace.frontmostApplication
      func satisfied() throws -> Bool {
        if self == .quit { return app.isTerminated && !process.isCurrent }
        _ = try process.validate()
        switch self {
        case .activate: return app.isActive && !app.isHidden && workspace.frontmostApplication == app
        case .hide: return app.isHidden && !app.isActive && workspace.frontmostApplication != nil && workspace.frontmostApplication != app
        case .restore: return !app.isHidden
        default: throw Refusal.forbidden
        }
      }
      try check()
      guard .now < deadline, front != nil else { throw Refusal.stale }
      if self != .quit, try satisfied() { return }
      func beforeSend() throws {
        _ = try process.validate()
        try check()
        guard .now < deadline, workspace.frontmostApplication == front else { throw Refusal.stale }
        onDispatch()
      }
      if (self == .hide && front == app) || ((self == .hide || self == .restore) && AXIsProcessTrusted()) {
        // Even a background instance can acknowledge hide() and remain visible.
        // Prefer its PID-bound AX attribute and never retry after dispatch.
        guard AXIsProcessTrusted() else { throw AXPermissionDenied() }
        let root = AXUIElementCreateApplication(process.pid)
        guard root.belongs(to: process.pid),
          try root.checkedRead(kAXHiddenAttribute) as? Bool == (self == .restore) else { throw Refusal.stale }
        try root.write(kAXHiddenAttribute, self == .hide ? kCFBooleanTrue : kCFBooleanFalse,
          beforeSend: beforeSend)
      } else {
        try beforeSend()
        let accepted: Bool
        switch self {
        case .activate: accepted = app.activate(options: [])
        case .hide: accepted = app.hide()
        case .restore: accepted = app.unhide()
        case .quit: accepted = app.terminate()
        default: throw Refusal.forbidden
        }
        guard accepted else { throw Refusal.unconfirmed }
      }
      let end = min(deadline, .now + .seconds(self == .quit ? 3 : 1))
      // Frontmost can change before AppKit finishes its activation transition.
      // Require a stable readback before the next operation can target this app.
      var since: ContinuousClock.Instant?
      while .now < end {
        try check()
        if try satisfied() {
          if self == .quit { return }
          let start = since ?? .now
          if .now >= start + .milliseconds(150) { return }
          since = start
        } else {
          since = nil
        }
        Thread.sleep(forTimeInterval: 0.025)
      }
      // Never dismiss a save sheet, retry a quit, or escalate to force termination.
      throw Refusal.unconfirmed
    }
  }
#endif
