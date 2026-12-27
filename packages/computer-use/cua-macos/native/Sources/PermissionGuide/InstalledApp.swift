#if DEBUG || AGH_RELEASE
  import Foundation
  import Security

  // A local guide may also be opened by Finder. The CLI checks its own receipt
  // separately. Never take an app path, identity or requirement from the caller.
  struct InstalledApp {
    #if AGH_LOCAL_SIGNED
      static let identifier = "ai.agnes.computer-use.local"
    #elseif AGH_RELEASE
      static let identifier = "ai.agnes.computer-use"
    #else
      static let identifier = "ai.agnes.computer-use.debug"
    #endif
    #if DEBUG && !AGH_RELEASE
      static let filename = "AGH Computer Use Dev.app"
    #else
      static let filename = "AGH Computer Use.app"
    #endif
    static let base = "Library/Application Support/Agnes Harness/Computer Use/"
    #if AGH_RELEASE
      // Derive the immutable installation directory from this signed executable, never a caller path.
      static let generation = try? IndependentLaunch.runtime()
      static let relativePath = base + (generation ?? "") + "/" + filename
    #else
      static let relativePath = base + filename
    #endif
    private let app: URL
    private let executable: URL
    private let bundleFile: FileID
    private let binaryFile: FileID

    private struct FileID: Equatable {
      let device: dev_t
      let inode: ino_t

      init(_ url: URL, type: mode_t) throws {
        var info = stat()
        guard url.resolvingSymlinksInPath().path == url.path,
          lstat(url.path, &info) == 0, info.st_mode & S_IFMT == type
        else { throw Refusal.forbidden }
        device = info.st_dev
        inode = info.st_ino
      }
    }

    init() throws {
      guard getuid() == geteuid(), let home = getpwuid(getuid())?.pointee.pw_dir else {
        throw Refusal.forbidden
      }
      #if AGH_RELEASE
        guard Self.generation != nil else { throw Refusal.forbidden }
      #endif
      app = URL(fileURLWithPath: String(cString: home), isDirectory: true)
        .appendingPathComponent(Self.relativePath, isDirectory: true)
      executable = app.appendingPathComponent("Contents/MacOS/AGH Computer Use", isDirectory: false)
      guard Bundle.main.bundleURL.path == app.path,
        Bundle.main.executableURL?.path == executable.path,
        Bundle.main.bundleIdentifier == Self.identifier
      else { throw Refusal.forbidden }
      bundleFile = try FileID(app, type: S_IFDIR)
      binaryFile = try FileID(executable, type: S_IFREG)
    }

    func current() throws -> URL {
      guard Self.validSignature(app: app),
        try FileID(app, type: S_IFDIR) == bundleFile,
        try FileID(executable, type: S_IFREG) == binaryFile
      else { throw Refusal.forbidden }
      return app
    }

    // Recreate static code each time to avoid cached results after an update.
    // SecCodeCheckValidity binds the disk CodeDirectory hash to the live task.
    static func validSignature(app: URL, peer: SecCode? = nil) -> Bool {
      let flags = SecCSFlags()
      var disk: SecStaticCode?
      var running: SecCode?
      var info: CFDictionary?
      var requirement: SecRequirement?
      let strict = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckNestedCode)
      guard SecStaticCodeCreateWithPath(app as CFURL, flags, &disk) == errSecSuccess,
        let disk, SecStaticCodeCheckValidity(disk, strict, nil) == errSecSuccess,
        SecCodeCopySigningInformation(disk, flags, &info) == errSecSuccess,
        let signature = info as? [String: Any],
        signature[kSecCodeInfoIdentifier as String] as? String == Self.identifier,
        let hash = signature[kSecCodeInfoUnique as String] as? Data, hash.count == 20,
        SecCodeCopySelf(flags, &running) == errSecSuccess, let running
      else { return false }
      let hex = hash.map { String(format: "%02x", $0) }.joined()
      #if AGH_RELEASE && !AGH_LOCAL_SIGNED
        let prefix =
          "anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and "
      #else
        let prefix = ""
      #endif
      let rule = prefix + "identifier \"\(Self.identifier)\" and cdhash H\"\(hex)\""
      guard SecRequirementCreateWithString(rule as CFString, flags, &requirement) == errSecSuccess,
        let requirement
      else { return false }
      guard SecCodeCheckValidity(running, flags, requirement) == errSecSuccess else { return false }
      guard let peer else { return true }
      return SecCodeCheckValidity(peer, flags, requirement) == errSecSuccess
    }
  }
#endif
