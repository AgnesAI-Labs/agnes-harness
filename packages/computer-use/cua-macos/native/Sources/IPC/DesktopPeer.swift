#if DEBUG || AGH_RELEASE
  import Foundation
  import Security

  /// Read-only diagnostic. Use the same kernel peer identity check as a live
  /// approval, without allocating an offer, touching AX or redeeming a receipt.
  public func desktopPeerStatus(_ path: String) -> String {
    let peer = DesktopPeer(path: path, signature: Data())
    do {
      try peer.withVerifiedConnection(diagnostic: true) { fd in
        let request = Data("{\"probe\":\"agh-cu-peer-v1\"}\n".utf8)
        let sent = request.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
        let expected = Array("agh-cu-peer-v1\n".utf8)
        var reply = [UInt8](repeating: 0, count: expected.count)
        guard sent == request.count,
          recv(fd, &reply, expected.count, MSG_WAITALL) == expected.count,
          reply == expected else { throw Refusal.unavailable }
      }
      return "verified"
    } catch PeerFailure.mismatch {
      return "mismatch"
    } catch {
      return "unavailable"
    }
  }

  private enum PeerFailure: Error { case mismatch }

  /// The forwarding Host cannot establish trust by supplying its own public key.
  /// Confirm the exact signed decision over a second, OS-authenticated connection.
  struct DesktopPeer {
    let path: String
    let signature: Data

    func confirm(sample: Bool = false) throws -> pid_t {
      try demand(Self.valid(path) && signature.count == 64)
      return try withVerifiedConnection { fd in
        let key = (sample ? "sample:" : "") + sha(signature)
        let payload = Data("{\"verify\":\"\(key)\"}\n".utf8)
        let written = payload.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
        var ack: UInt8 = 0
        try demand(written == payload.count && Darwin.read(fd, &ack, 1) == 1 && ack == 49)
      }
    }

    @discardableResult
    func withVerifiedConnection(diagnostic: Bool = false, _ run: (Int32) throws -> Void) throws -> pid_t {
      try demand(Self.valid(path))
      let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
      try demand(fd >= 0)
      defer { Darwin.close(fd) }
      var timeout = timeval(tv_sec: 2, tv_usec: 0)
      var one: Int32 = 1
      try demand(setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, 4) == 0)
      for option in [SO_RCVTIMEO, SO_SNDTIMEO] {
        try demand(
          setsockopt(fd, SOL_SOCKET, option, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0)
      }
      var address = sockaddr_un()
      let size = MemoryLayout<sockaddr_un>.size
      address.sun_family = sa_family_t(AF_UNIX)
      address.sun_len = UInt8(size)
      withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
      let connected = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
          Darwin.connect(fd, $0, socklen_t(size))
        }
      }
      try demand(connected == 0)
      let pid: pid_t
      do { pid = try Self.validate(fd) }
      catch {
        if diagnostic { throw PeerFailure.mismatch }
        throw error
      }
      try run(fd)
      return pid
    }

    static func valid(_ path: String) -> Bool {
      path.range(
        of: #"\A/tmp/agh-control-[a-zA-Z0-9]{6}/owner\.sock\z"#, options: .regularExpression) != nil
    }

    static func validate(_ fd: Int32) throws -> pid_t {
      var uid: uid_t = 0
      var gid: gid_t = 0
      var token = audit_token_t()
      var length = socklen_t(MemoryLayout<audit_token_t>.size)
      try demand(getpeereid(fd, &uid, &gid) == 0 && uid == getuid() && uid != 0)
      try demand(
        getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) == 0
          && length == MemoryLayout<audit_token_t>.size)
      #if AGH_RELEASE
        let flags = SecCSFlags()
        var own: SecCode?
        var ownStatic: SecStaticCode?
        var info: CFDictionary?
        var peer: SecCode?
        var requirement: SecRequirement?
        let attributes = [
          kSecGuestAttributeAudit as String: withUnsafeBytes(of: token) { Data($0) }
        ]
        guard SecCodeCopySelf(flags, &own) == errSecSuccess, let own,
          SecCodeCopyStaticCode(own, flags, &ownStatic) == errSecSuccess, let ownStatic,
          SecCodeCopySigningInformation(
            ownStatic, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, flags, &peer)
            == errSecSuccess, let peer
        else { throw Refusal.forbidden }
        #if AGH_LOCAL_SIGNED
          // Compare the live audit-token peer with our own signing certificate.
          // A matching identifier or login UID alone is never sufficient.
          var peerInfo: CFDictionary?
          var staticPeer: SecStaticCode?
          func leaf(_ dictionary: CFDictionary?) -> Data? {
            let certificates = (dictionary as? [String: Any])?[kSecCodeInfoCertificates as String]
              as? [SecCertificate]
            guard let certificate = certificates?.first else { return nil }
            return SecCertificateCopyData(certificate) as Data
          }
          guard let expected = leaf(info),
            SecCodeCopyStaticCode(peer, flags, &staticPeer) == errSecSuccess, let staticPeer,
            SecCodeCopySigningInformation(
              staticPeer, SecCSFlags(rawValue: kSecCSSigningInformation), &peerInfo
            ) == errSecSuccess, leaf(peerInfo) == expected
          else { throw Refusal.forbidden }
          let rule = #"identifier "com.agnesai.harness.desktop""#
        #else
          guard let team = (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String,
            team.range(of: #"\A[A-Z0-9]{10}\z"#, options: .regularExpression) != nil
          else { throw Refusal.forbidden }
          let rule = """
            anchor apple generic and identifier "com.agnesai.harness.desktop" and
            certificate leaf[subject.OU] = "\(team)" and
            certificate leaf[field.1.2.840.113635.100.6.1.13] exists
            """
        #endif
        try demand(
          SecRequirementCreateWithString(rule as CFString, flags, &requirement) == errSecSuccess)
        guard let requirement else { throw Refusal.forbidden }
        try demand(SecCodeCheckValidity(peer, flags, requirement) == errSecSuccess)
      #else
        // Development assumes a trusted checkout. Neither an arbitrary Electron
        // entry point nor a process merely sharing the login UID is sufficient.
        var packages = URL(fileURLWithPath: #filePath)
        for _ in 0..<6 { packages.deleteLastPathComponent() }
        let desktop = packages.appendingPathComponent("desktop").resolvingSymlinksInPath()
        let executable = desktop.appendingPathComponent(
          "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
        ).resolvingSymlinksInPath()
        let pid = pid_t(bitPattern: token.val.5)
        var buffer = [CChar](repeating: 0, count: 4096)
        try demand(
          pid > 1 && proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0
            && String(cString: buffer) == executable.path)
        var mib = [CTL_KERN, KERN_PROCARGS2, pid]
        var bufferLength = Int(sysconf(_SC_ARG_MAX))
        try demand(bufferLength > 4 && bufferLength <= 4_194_304)
        var raw = [UInt8](repeating: 0, count: bufferLength)
        defer {
          raw.withUnsafeMutableBytes { bytes in
            _ = memset_s(bytes.baseAddress!, bytes.count, 0, bytes.count)
          }
        }
        try demand(sysctl(&mib, 3, &raw, &bufferLength, nil, 0) == 0 && bufferLength > 4)
        let count = raw.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) }
        let arguments = raw[4..<bufferLength].split(
          separator: 0, maxSplits: 3, omittingEmptySubsequences: true)
        try demand(
          count == 2 && arguments.count >= 3
            && String(decoding: arguments[1], as: UTF8.self) == executable.path
            && String(decoding: arguments[2], as: UTF8.self) == desktop.path + "/")
      #endif
      return pid_t(bitPattern: token.val.5)
    }
  }
#endif
