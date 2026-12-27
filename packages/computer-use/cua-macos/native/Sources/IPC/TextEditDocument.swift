#if DEBUG || AGH_RELEASE
  import AppKit

  enum TextEditDocument {
    // Only the local picker can create this document. No client-supplied paths,
    // existing editor processes or document contents are accepted.
    static func open() throws -> ProcessRef {
      let editor = URL(fileURLWithPath: "/System/Applications/TextEdit.app", isDirectory: true)
      let previous = Set(NSWorkspace.shared.runningApplications.map(\.processIdentifier))
      let folder = FileManager.default.temporaryDirectory.appendingPathComponent(
        "AGH-" + UUID().uuidString, isDirectory: true)
      try FileManager.default.createDirectory(
        at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
      let file = folder.appendingPathComponent("AGH-" + UUID().uuidString.prefix(8) + ".txt")
      try Data().write(to: file, options: .withoutOverwriting)
      let config = NSWorkspace.OpenConfiguration()
      config.createsNewApplicationInstance = true
      config.allowsRunningApplicationSubstitution = false
      config.promptsUserIfNeeded = false
      var opened: NSRunningApplication?
      var finished = false
      NSWorkspace.shared.open([file], withApplicationAt: editor, configuration: config) {
        app, error in
        DispatchQueue.main.async {
          if error == nil { opened = app }
          finished = true
        }
      }
      let deadline = ContinuousClock.now + .seconds(10)
      while !finished && ContinuousClock.now < deadline {
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
      }
      guard let opened, let process = ProcessRef(opened), !previous.contains(process.pid),
        process.bundle == "com.apple.TextEdit",
        process.location.path == editor.resolvingSymlinksInPath().path
      else { throw Refusal.unavailable }
      while ContinuousClock.now < deadline {
        if let windows = try? process.windows(), windows.count == 1,
          let document = windows[0].ax.read(kAXDocumentAttribute) as? String,
          let url = URL(string: document), url.isFileURL,
          url.resolvingSymlinksInPath().path == file.resolvingSymlinksInPath().path
        {
          return process
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
      }
      throw Refusal.unavailable
    }
  }
#endif
