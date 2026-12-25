#if DEBUG || AGH_RELEASE
  import AppKit
  import Security

  struct LaunchReceipt: Hashable {
    let pid: pid_t
    let started: UInt64
    let identity: String

    struct ExistingInstance: Error, Equatable {}
    fileprivate struct ForegroundChange: Error { let verified: LaunchReceipt }

    // A stopped installation may have started while the app card was visible.
    // Reuse only a single, independently verified instance of that installation.
    static func reusable(_ live: [Self], expected: String) throws -> Self? {
      if live.isEmpty { return nil }
      guard live.count == 1, let process = live.first, process.identity == expected
      else { throw Refusal.stale }
      return process
    }

    // An explicit launch may coexist with the selected process. Never adopt
    // a sibling, a recycled PID or a concurrent startup as the new instance.
    func verify(
      expected: String, previous: Set<pid_t>, dispatched: UInt64, current: [Self],
      existing: [Self] = [], foregroundPermitted: Bool = true
    ) throws {
      guard identity == expected,
        existing.allSatisfy({ $0.identity == expected && previous.contains($0.pid) }),
        Set(existing.map(\.pid)).count == existing.count,
        Set(current.map(\.pid)).count == current.count
      else { throw Refusal.unconfirmed }
      if existing.contains(self), Set(current) == Set(existing) { throw ExistingInstance() }
      guard !previous.contains(pid), started >= dispatched,
        Set(current) == Set(existing + [self])
      else { throw Refusal.unconfirmed }
      guard foregroundPermitted else { throw ForegroundChange(verified: self) }
    }
  }

  extension LaunchAttempt {
    // A focus change outside the signed scope blocks publication. Let the
    // generic attempt record the verified dispatch before refusing to publish
    // a process that took focus. All unverified errors still escape inside it.
    func open(_ call: MethodCall, _ run: (() -> Void) throws -> ProcessRef) throws -> ProcessRef {
      let outcome: Result<ProcessRef, LaunchReceipt.ForegroundChange> = try open(call) { dispatch in
        var sent = false
        defer { if sent { dispatch() } }
        do { return .success(try run { sent = true }) }
        catch let change as LaunchReceipt.ForegroundChange { return .failure(change) }
      }
      return try outcome.get()
    }
  }

  // Only the private discovery response includes the verified location. Neither
  // the approval pipe nor the query supplies a URL or arguments to open.
  struct DesktopInstallation {
    let app: DesktopOffer.App
    private let url: URL
    var path: String { url.path }

    enum Domain: CaseIterable {
      case system, local, user

      var root: URL {
        switch self {
        case .system: return URL(fileURLWithPath: "/System/Applications", isDirectory: true)
        case .local: return URL(fileURLWithPath: "/Applications", isDirectory: true)
        case .user:
          return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Applications", isDirectory: true)
        }
      }
    }

    static func inventory(roots: [URL]) -> [String: [URL]] {
      let files = FileManager.default
      var seen = Set<String>()
      var result = [String: [URL]]()
      for root in roots {
        guard root.resolvingSymlinksInPath().path == root.path,
          let entries = files.enumerator(at: root,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles, .skipsPackageDescendants])
        else { continue }
        for case let entry as URL in entries where entry.pathExtension.lowercased() == "app" {
          entries.skipDescendants()
          // FileManager may return a different spelling of the root (/private/var vs /var).
          // Reject links explicitly and compare only canonical paths inside the approved root.
          let url = entry.resolvingSymlinksInPath()
          guard let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
            values.isDirectory == true, values.isSymbolicLink == false,
            url.path.hasPrefix(root.path + "/"), seen.insert(url.path).inserted,
            let bundle = Bundle(url: url),
            let id = bundle.bundleIdentifier, !id.isEmpty, id.utf8.count <= 255,
            bundle.infoDictionary?["CFBundlePackageType"] as? String == "APPL",
            bundle.infoDictionary?["LSBackgroundOnly"] as? Bool != true,
            bundle.infoDictionary?["LSUIElement"] as? Bool != true
          else { continue }
          result[id, default: []].append(url)
        }
      }
      return result
    }

    // A headless helper can default to English even on a localized desktop.
    static func displayName(_ package: Bundle, fallback: String, languages: [String]) -> String {
      if #available(macOS 15.4, *) {
        for key in ["CFBundleDisplayName", "CFBundleName"] {
          let label = package.localizedString(
            forKey: key, value: nil, table: "InfoPlist",
            localizations: languages.map { Locale.Language(identifier: $0) })
          if label != key && !short(label).isEmpty { return short(label) }
        }
      }
      return short(fallback)
    }

    private static func inspect(_ url: URL, bundle: String, full: Bool, query: String? = nil) -> Self? {
      // Narrow discovery using public bundle metadata before checking signatures. Never
      // use the query as a path or offer a match without the original identity checks.
      guard let package = Bundle(url: url) else { return nil }
      let name =
        package.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
        ?? package.object(forInfoDictionaryKey: "CFBundleName") as? String ?? bundle
      let label = displayName(package, fallback: name, languages: Locale.preferredLanguages)
      let base = short(package.infoDictionary?["CFBundleName"] as? String ?? name)
      if let query, !query.isEmpty {
        if query.contains("/") {
          guard url.path.caseInsensitiveCompare(query) == .orderedSame else { return nil }
        } else {
          let text = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
          let file = url.deletingPathExtension().lastPathComponent
          guard !text.isEmpty, [label, base, bundle, file].contains(where: {
            $0.lowercased().contains(text)
          }) else { return nil }
        }
      }
      var disk: SecStaticCode?
      var requirement: SecRequirement?
      let flags = SecCSFlags()
      // Do not walk the resources of every installed application during discovery.
      // Recreate the static code and validate the selected bundle before dispatch.
      let checks =
        full
        ? kSecCSStrictValidate | kSecCSCheckNestedCode | kSecCSCheckAllArchitectures
        : kSecCSDoNotValidateResources
      guard url.resolvingSymlinksInPath().path == url.path,
        SecStaticCodeCreateWithPath(url as CFURL, flags, &disk) == errSecSuccess, let disk,
        SecRequirementCreateWithString("anchor apple generic" as CFString, flags, &requirement)
          == errSecSuccess, let requirement,
        SecStaticCodeCheckValidity(disk, SecCSFlags(rawValue: checks), requirement)
          == errSecSuccess,
        let signature = DesktopApproval.signedIdentity(disk, path: url.path, bundle: bundle)
      else { return nil }
      let app = DesktopOffer.App(
        name: label, bundle: bundle, identity: signature.id, strong: true,
        running: false, alternateName: base.isEmpty || base == label ? nil : base,
        publisher: signature.publisher)
      return Self(app: app, url: url)
    }

    static func discover(
      limit: Int, active: Set<String>, activePaths: Set<String> = [],
      domains: [Domain] = Domain.allCases, query: String? = nil
    ) -> [Self] {
      guard limit > 0 else { return [] }
      let installs = inventory(roots: domains.map(\.root))
      var result = [Self]()
      for id in installs.keys.sorted() where !active.contains(id) {
        let urls = installs[id, default: []].sorted { $0.path < $1.path }
        for url in urls where !activePaths.contains(url.path) {
          guard let candidate = inspect(url, bundle: id, full: false, query: query) else { continue }
          result.append(candidate)
          if result.count == limit { return result }
        }
      }
      return result
    }

    private func receipt(_ process: ProcessRef) throws -> LaunchReceipt {
      guard process.bundle == app.bundle, process.location.path == url.path,
        (try? process.validate()) != nil
      else { throw Refusal.unconfirmed }
      let signature = DesktopApproval.identity(process)
      guard signature.strong else { throw Refusal.unconfirmed }
      return LaunchReceipt(pid: process.pid, started: process.launched, identity: signature.id)
    }

    func checkForOpen() throws {
      _ = try LaunchReceipt.reusable(liveReceipts(), expected: app.identity)
    }

    func checkStopped() throws {
      guard NSRunningApplication.runningApplications(withBundleIdentifier: app.bundle).isEmpty
      else { throw Refusal.stale }
    }

    enum Request {
      case ensureRunning, allowSelfActivation

      func acceptsFrontChange(to front: pid_t?, launched: pid_t) -> Bool {
        guard case .allowSelfActivation = self else { return false }
        return front == launched
      }
      case newInstance(selected: ProcessRef?)

      var configuration: NSWorkspace.OpenConfiguration {
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.addsToRecentItems = false
        config.allowsRunningApplicationSubstitution = false
        config.promptsUserIfNeeded = false
        switch self {
        case .ensureRunning, .allowSelfActivation: config.createsNewApplicationInstance = false
        case .newInstance: config.createsNewApplicationInstance = true
        }
        return config
      }
    }

    private static func listed(_ url: URL, bundle: String) -> Bool {
      let installs = inventory(roots: Domain.allCases.map(\.root))
      return installs[bundle]?.contains { $0.path == url.path } == true
    }

    static func selectedInstallation(_ selected: ProcessRef) throws -> Self {
      let url = selected.location
      guard listed(url, bundle: selected.bundle),
        let installation = inspect(url, bundle: selected.bundle, full: false),
        try installation.receipt(selected).identity == installation.app.identity
      else { throw Refusal.stale }
      return installation
    }

    private func liveReceipts() throws -> [LaunchReceipt] {
      let live = NSRunningApplication.runningApplications(withBundleIdentifier: app.bundle)
      guard live.count <= 128 else { throw Refusal.unavailable }
      return try live.map {
        guard let process = ProcessRef($0) else { throw Refusal.unconfirmed }
        return try receipt(process)
      }
    }

    func open(
      _ request: Request = .ensureRunning, deadline: ContinuousClock.Instant,
      onDispatch: () -> Void, checkSession: () throws -> Void
    ) throws -> ProcessRef {
      try checkSession()
      guard Self.listed(url, bundle: app.bundle),
        Self.inspect(url, bundle: app.bundle, full: true)?.app == app
      else { throw Refusal.stale }
      let workspace = NSWorkspace.shared
      let config = request.configuration
      // Wait on the work lane. The AppKit and control lanes stay responsive.
      let completed = DispatchSemaphore(value: 0)
      var opened: NSRunningApplication?
      try checkSession()
      let existing = try liveReceipts()
      if !config.createsNewApplicationInstance,
        let verified = try LaunchReceipt.reusable(existing, expected: app.identity) {
        guard let live = NSRunningApplication(processIdentifier: verified.pid),
          live.isFinishedLaunching, let process = ProcessRef(live),
          try receipt(process) == verified, try liveReceipts() == [verified], .now < deadline
        else { throw Refusal.stale }
        try checkSession()
        return process
      }
      if case .newInstance(let selected?) = request {
        guard existing.contains(try receipt(selected)) else { throw Refusal.stale }
      } else {
        guard existing.isEmpty else { throw Refusal.stale }
      }
      let running = workspace.runningApplications
      let previous = Set(running.map(\.processIdentifier))
      let peers = running.filter { $0.bundleIdentifier == app.bundle }
      guard Set(peers.map(\.processIdentifier)) == Set(existing.map(\.pid)),
        let front = workspace.frontmostApplication, .now < deadline
      else { throw Refusal.stale }
      let end = min(deadline, .now + .seconds(10))
      try checkSession()
      guard front == workspace.frontmostApplication, .now < end else { throw Refusal.stale }
      let dispatched = UInt64(Date().timeIntervalSince1970 * 1_000_000)
      onDispatch()
      workspace.openApplication(at: url, configuration: config) { application, error in
        if error == nil { opened = application }
        completed.signal()
      }
      // Never submit again. Nothing after this boundary can prove non-delivery.
      while completed.wait(timeout: .now() + .milliseconds(50)) == .timedOut {
        try checkSession()
        guard .now < end else { throw Refusal.unconfirmed }
      }
      guard let opened else { throw Refusal.unconfirmed }
      while !opened.isFinishedLaunching && !opened.isTerminated && .now < end {
        try checkSession()
        Thread.sleep(forTimeInterval: 0.05)
      }
      guard opened.isFinishedLaunching, !opened.isTerminated, let process = ProcessRef(opened)
      else { throw Refusal.unconfirmed }
      let result = try receipt(process)
      let current = try liveReceipts()
      try checkSession()
      guard .now < end, process.isCurrent
      else { throw Refusal.unconfirmed }
      let after = workspace.frontmostApplication
      let permitted = front == after || (after == opened && opened.isActive
        && request.acceptsFrontChange(to: after?.processIdentifier, launched: result.pid))
      try result.verify(
        expected: app.identity, previous: previous, dispatched: dispatched,
        current: current, existing: existing, foregroundPermitted: permitted)
      return process
    }
  }
#endif
