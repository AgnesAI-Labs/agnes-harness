#if DEBUG || AGH_RELEASE
  import CryptoKit
  import Foundation

  // The exact bytes, including the fresh challenge and running state, are signed.
  // Stopped and independent launches require distinct, single-use signatures.
  struct DesktopOffer {
    struct App: Encodable, Equatable {
      let name, bundle, identity: String
      let strong: Bool
      let running: Bool
      var alternateName: String? = nil
      var publisher: String? = nil
      var binding: String? = nil
    }
    private struct Payload: Encodable {
      let `protocol`: Int
      let candidate: String
      let challenge: String
      let apps: [App]
      let resume: Bool?
      let clipboard = true
      let newInstance = true
    }
    private let resume: Bool
    private let apps: [App]
    let data: Data
    let deadline: ContinuousClock.Instant
    let resumeWait: Bool

    init(apps: [App], resume: Bool = false, candidate: String,
      approvalExpiresAt: Int? = nil, deadline: ContinuousClock.Instant = .now + .seconds(90))
      throws
    {
      guard UUID(uuidString: candidate) != nil, apps.count == 1,
        let app = apps.first, app.binding != nil, app.running || app.strong
      else { throw Refusal.forbidden }
      // Only the initial v4 takeover challenge can use Core's longer budget.
      // Never propagate this deadline to a launch intent, lease or operation.
      resumeWait = resume && approvalExpiresAt != nil
      if let approvalExpiresAt {
        let now = ContinuousClock.now
        let left = approvalExpiresAt - Int(Date().timeIntervalSince1970 * 1000)
        try demand(left > 0)
        let limit = now + .milliseconds(left)
        self.deadline = resume ? limit : min(deadline, limit)
      } else {
        self.deadline = deadline
      }
      let challenge = sha(Data(UUID().uuidString.utf8))
      self.apps = apps
      self.resume = resume
      data = try JSONEncoder().encode(
        Payload(protocol: 4, candidate: candidate, challenge: challenge, apps: self.apps, resume: resume ? true : nil))
    }

    private func matches(_ query: String, index: Int) throws {
      let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      try demand(
        !needle.isEmpty && query.utf16.count <= 128 && !needle.contains("/")
          && !needle.contains(":") && !needle.contains("\\"))
      let app = apps[index]
      guard [app.name, app.bundle, app.alternateName].contains(where: { $0?.lowercased() == needle })
      else { throw Refusal.ambiguous }
    }

    func authorize(_ bytes: Data, confirm: (DesktopPeer) throws -> Void) throws -> Int {
      try demand(.now < deadline && bytes.count <= 2048)
      let response = try Wire.object(bytes)
      let index = try response.number("index")
      let mode = try response.string("mode")
      try demand(apps.indices.contains(index) && ["app", "step"].contains(mode))
      var fields: Set<String> = ["index", "mode", "publicKey", "signature", "socket"]
      var subject = "\(sha(data))|\(index)|\(mode)"
      do {
        fields.formUnion(["term", "grantRevision"])
        let term = try response.string("term")
        let revision = try response.number("grantRevision")
        try demand(revision > 0 && (term == "session" || (term == "persistent" && apps[index].strong)))
        subject += "|\(term)|\(revision)"
      }
      let input: String
      if !apps[index].running {
        try response.fields(fields.union(["launch", "query"]))
        let query = try response.string("query")
        try demand(try !JSONDecoder().decode(Launch.self, from: bytes).launch)
        try matches(query, index: index)
        input = "agh-desktop-select-v4|\(subject)|\(query)"
      } else {
        try response.fields(fields)
        input = "agh-desktop-v4|\(subject)"
      }
      // A Desktop unaware of takeover can sign the offer using a remembered
      // grant. Only a signature over the explicit resume subject is acceptable.
      let decision = resume ? "agh-resume-v1|" + input : input
      guard let key = Data(base64Encoded: try response.string("publicKey")),
        let signature = Data(base64Encoded: try response.string("signature")),
        try Curve25519.Signing.PublicKey(rawRepresentation: key).isValidSignature(
          signature, for: Data(decision.utf8))
      else { throw Refusal.forbidden }
      let path = try response.string("socket")
      try demand(DesktopPeer.valid(path))
      try confirm(DesktopPeer(path: path, signature: signature))
      try demand(.now < deadline)
      return index
    }

    // A launch signature binds the exact verified selection (including challenge,
    // catalog, query and mode) to one operation, under the same Desktop key.
    struct LaunchIntent {
      let selection, query: String
      let key: Curve25519.Signing.PublicKey
      let path: String

      init(verified bytes: Data) throws {
        let response = try Wire.object(bytes)
        query = try response["query"] == nil ? "" : response.string("query")
        selection = try response.string("signature")
        path = try response.string("socket")
        guard let raw = Data(base64Encoded: try response.string("publicKey")) else {
          throw Refusal.forbidden
        }
        key = try Curve25519.Signing.PublicKey(rawRepresentation: raw)
      }

      @discardableResult
      func verify(_ bytes: Data, operation: String, newInstance: Bool = false,
        confirm: (DesktopPeer) throws -> Void) throws -> Bool {
        let response = try Wire.object(bytes)
        try response.fields(["launch", "operation", "signature"])
        try demand(try JSONDecoder().decode(Launch.self, from: bytes).launch)
        try demand(try response.string("operation") == operation)
        let purpose = newInstance ? "agh-desktop-instance-v1" : "agh-desktop-launch-v3"
        guard let signature = Data(base64Encoded: try response.string("signature")) else { throw Refusal.forbidden }
        func signed(_ domain: String) -> Bool {
          key.isValidSignature(signature, for: Data("\(domain)|\(selection)|\(operation)".utf8))
        }
        let acceptsFocus = !newInstance && signed("agh-desktop-launch-focus-v1")
        guard acceptsFocus || signed(purpose) else { throw Refusal.forbidden }
        try confirm(DesktopPeer(path: path, signature: signature))
        return acceptsFocus
      }
    }

    private struct Launch: Decodable { let launch: Bool }
  }
#endif
