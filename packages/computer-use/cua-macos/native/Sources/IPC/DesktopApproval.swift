#if DEBUG || AGH_RELEASE
  import AppKit
  import Security

  public func desktopCatalog(_ path: String, runningOnly: Bool, query: String? = nil) throws -> Data {
    _ = try InstalledApp().current()
    try demand(desktopPeerStatus(path) == "verified")
    try demand(desktopAvailable())
    let rows = try ApplicationTarget.catalog(runningOnly: runningOnly, query: query)
    return try JSONEncoder().encode(rows.map(\.catalogEntry))
  }

  // Only the native process enumerates applications. The response selects one
  // entry of this exact offer, never an arbitrary PID, path or window.
  enum DesktopApproval {
    static func signedIdentity(_ disk: SecStaticCode, path: String, bundle: String)
      -> (id: String, publisher: String?)?
    {
      var info: CFDictionary?
      guard
        SecCodeCopySigningInformation(disk, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
          == errSecSuccess,
        let signing = info as? [String: Any],
        signing[kSecCodeInfoIdentifier as String] as? String == bundle,
        let cd = signing[kSecCodeInfoUnique as String] as? Data, cd.count >= 20
      else { return nil }
      // The callers already validated the Apple anchor. Never infer a signer
      // from a bundle display name, identifier or editable Info.plist field.
      let chain = signing[kSecCodeInfoCertificates as String] as? [SecCertificate]
      var commonName: CFString?
      if let signer = chain?.first,
        SecCertificateCopyCommonName(signer, &commonName) != errSecSuccess
      { commonName = nil }
      return (sha(Data("\(path)|\(bundle)|\(sha(cd))".utf8)), commonName as String?)
    }

    static func identity(_ target: ProcessRef) -> (id: String, strong: Bool, publisher: String?) {
      let path = target.location.path
      let weak = sha(Data("\(path)|\(target.bundle)|\(target.pid)|\(target.launched)".utf8))
      var code: SecCode?
      var disk: SecStaticCode?
      var requirement: SecRequirement?
      let flags = SecCSFlags()
      // Match discovery's whole-bundle reference. A universal app can run a
      // different architecture than the one selected by a path lookup.
      let all = SecCSFlags(rawValue: kSecCSUseAllArchitectures)
      let attrs = [kSecGuestAttributePid as String: NSNumber(value: target.pid)]
      guard
        SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, flags, &code) == errSecSuccess,
        let code, SecCodeCopyStaticCode(code, all, &disk) == errSecSuccess, let disk,
        SecRequirementCreateWithString("anchor apple generic" as CFString, flags, &requirement)
          == errSecSuccess,
        let requirement, SecCodeCheckValidity(code, flags, requirement) == errSecSuccess,
        let signature = signedIdentity(disk, path: path, bundle: target.bundle)
      else { return (weak, false, nil) }
      return (signature.id, true, signature.publisher)
    }

    enum Selection {
      case running(ProcessRef, clipboard: Bool = false, launch: DesktopLaunch? = nil)
      case installed(DesktopLaunch)
    }

    static func decision(_ pipe: FileHandle, timeout: Int32) throws -> Data {
      try decision(pipe, until: .now + .milliseconds(timeout))
    }

    static func decision(_ pipe: FileHandle, until end: ContinuousClock.Instant) throws -> Data {
      var data = Data()
      // A launch-capable selection keeps fd 6 open for the subsequent launch intent.
      // Foundation can wait to fill upToCount even after a complete short line.
      var buffer = [UInt8](repeating: 0, count: 1024)
      while data.last != 10 {
        try demand(data.count < 2048)
        var fd = pollfd(fd: pipe.fileDescriptor, events: Int16(POLLIN), revents: 0)
        let remaining = ContinuousClock.now.duration(to: end).components
        let ms = remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000
        guard ms > 0 else { throw Refusal.unavailable }
        // Core deadlines may exceed poll's signed 32-bit millisecond range.
        let result = poll(&fd, 1, Int32(clamping: ms))
        if result == 0 || (result < 0 && errno == EINTR) { continue }
        guard result == 1, fd.revents & Int16(POLLIN) != 0 else { throw Refusal.unavailable }
        let count = Darwin.read(fd.fd, &buffer, min(2048 - data.count, buffer.count))
        guard count > 0 else { throw Refusal.forbidden }
        data.append(contentsOf: buffer.prefix(count))
      }
      try demand(.now < end && data.firstIndex(of: 10) == data.count - 1)
      return data
    }

    static func describe(_ target: ProcessRef) throws -> DesktopOffer.App {
      let name = try target.validate().localizedName ?? target.bundle
      let identity = identity(target)
      let base = short(Bundle(url: target.location)?.infoDictionary?["CFBundleName"] as? String)
      return DesktopOffer.App(
        name: short(name), bundle: target.bundle, identity: identity.id,
        strong: identity.strong, running: true,
        alternateName: base.isEmpty || base == short(name) ? nil : base, publisher: identity.publisher)
    }

    static func select(
      resume: Bool, approvalExpiresAt: Int? = nil,
      selectedRef: (String) -> Void = { _ in },
      verified: (pid_t) -> Void, checkSession: () throws -> Void
    ) throws -> Selection {
      let helper = try InstalledApp()
      _ = try helper.current()
      let pipe = IndependentLaunch.file(6, closeOnDealloc: true)
      let list: [ProcessRef]
      let installed: [DesktopInstallation]
      let candidate: String
      let running: [DesktopOffer.App]
      let offer: DesktopOffer
      do {
        let selection = try Wire.object(decision(pipe, timeout: 5000))
        try selection.fields(["candidate", "binding", "running"])
        let id = try selection.string("candidate")
        let binding = try selection.string("binding")
        let live = try selection.number("running")
        try demand(live == 0 || live == 1)
        let catalog = live == 1
          ? try ApplicationTarget.catalog(runningOnly: true)
          : DesktopInstallation.discover(limit: .max, active: []).map(ApplicationTarget.init)
        let targets = catalog.filter { $0.app.running == (live == 1) && $0.catalogApp.binding == binding }
        guard targets.count == 1, let match = targets.first else { throw Refusal.stale }
        if let installation = match.installation { try installation.checkForOpen() }
        else { try match.validate() }
        list = targets.compactMap(\.process)
        installed = targets.compactMap(\.installation)
        running = list.isEmpty ? [] : [match.app]
        candidate = id
        offer = try DesktopOffer(apps: [match.catalogApp], resume: resume, candidate: id,
          approvalExpiresAt: approvalExpiresAt)
        selectedRef(id)
      }
      try pipe.write(contentsOf: offer.data + Data([10]))
      let data: Data
      if offer.resumeWait {
        guard let context = ConnectionContext.current else { throw Refusal.forbidden }
        data = try context.withResumeWait(until: offer.deadline) {
          try decision(pipe, until: offer.deadline)
        }
      } else {
        data = try decision(pipe, until: offer.deadline)
      }
      let index = try offer.authorize(data) { peer in
        try checkSession()
        verified(try peer.confirm())
      }
      try checkSession()
      if list.indices.contains(index) {
        let target = list[index]
        _ = try target.validate()
        try demand(identity(target).id == running[index].identity)
        var launch: DesktopLaunch?
        if running[index].strong, let record = try? DesktopInstallation.selectedInstallation(target),
          record.app.identity == running[index].identity
        {
          launch = try DesktopLaunch(
            record, intent: DesktopOffer.LaunchIntent(verified: data), pipe: pipe, selected: target, appRef: candidate)
        }
        return .running(target, clipboard: running[index].strong, launch: launch)
      }
      return .installed(
        try DesktopLaunch(
          installed[index - list.count], intent: DesktopOffer.LaunchIntent(verified: data),
          pipe: pipe, appRef: candidate))
    }
  }
#endif
