import Foundation
import CUADomain
import CUAProtocol
import CryptoKit

package struct MethodCall {
  package let kind: CUAProtocol.Method
  // Correlate a local launch receipt without retaining the signed permit.
  package let launchBinding: String?
  // Digest of the verified permit, including connection, lease, exact request
  // bytes, operation, grant and cancellation epoch. Never expose the permit.
  package let axBinding: String?
  package let operation, toolUseId: String
  package var method: String { kind.rawValue }
  package let params: Object
  package let grant, epoch: Int
  package let history, sample: Bool
  package let stateBytes: Int?
  package let allowReopen: Bool
  package let reopenFocus: Bool
  package let confirmsField: Bool
  package let semanticHover: Bool
  package let menuPaste: Bool
  package let actionRef: String?
  package let schemaRevision: String?

  // Match cua/channel.ts. The execution boundary supplies the live names
  // again, independently of the signed reference carried by the client.
  package static func actionReference(lease: String, params: Object, names: [String]) throws -> String {
    let action = try params.string("action")
    guard names.allSatisfy({ !$0.isEmpty && $0.utf8.allSatisfy { $0 < 128 } }),
      Set(names).count == names.count, names.contains(where: { $0.utf8.elementsEqual(action.utf8) })
    else { throw Refusal.forbidden }
    let window = try params["windowId"] == nil ? "" : params.string("windowId")
    let target = try [lease, params.string("appHandle"), window, params.string("snapshotId"),
      params.string("elementId"), action]
    return try sha(JSONSerialization.data(withJSONObject: target + names.sorted(), options: .withoutEscapingSlashes))
  }

  package init(_ payload: Object, connection: String, lease: String, key: SymmetricKey, fieldWrite: String? = nil) throws {
    try payload.fields(["toolUseId", "request", "grantRevision", "cancelEpoch", "operationId", "permit"],
      ["destination", "stateBytes", "allowReopen", "semanticHover", "menuPaste", "actionRef", "schemaRevision"])
    let destination = try payload["destination"] == nil ? "client" : payload.string("destination")
    history = destination == "history"
    sample = destination == "sample"
    try demand(payload["destination"] == nil || sample || history)
    grant = try payload.number("grantRevision")
    epoch = try payload.number("cancelEpoch")
    toolUseId = try payload.string("toolUseId")
    operation = try payload.string("operationId")
    guard grant > 0, UUID(uuidString: operation) != nil,
      let request = payload["request"] as? String,
      let permit = Data(base64Encoded: try payload.string("permit"))
    else { throw Refusal.forbidden }
    let bytes = Data(request.utf8)
    var fields = [
      "agh-method-v2", destination, connection, lease, operation, toolUseId, String(grant), String(epoch), sha(bytes),
    ]
    if payload["stateBytes"] != nil {
      let limit = try payload.number("stateBytes")
      try demand(destination == "client" && (1...1_048_576).contains(limit))
      fields += ["stateBytes", String(limit)]
      stateBytes = limit
    } else { stateBytes = nil }
    func signedFlag(_ key: String) throws -> Bool {
      guard let raw = payload[key] else { return false }
      guard destination == "client", let value = raw as? NSNumber,
        CFGetTypeID(value) == CFBooleanGetTypeID(), value.boolValue
      else { throw Refusal.forbidden }
      fields += [key, "true"]
      return true
    }
    allowReopen = try signedFlag("allowReopen")
    semanticHover = try signedFlag("semanticHover")
    menuPaste = try signedFlag("menuPaste")
    if payload["actionRef"] != nil || payload["schemaRevision"] != nil {
      let reference = try payload.string("actionRef")
      let revision = try payload.string("schemaRevision")
      guard destination == "client", reference.wholeMatch(of: #/[0-9a-f]{64}/#) != nil,
        revision == "macos-ax-1" else { throw Refusal.forbidden }
      fields += ["actionRef", reference, "schemaRevision", revision]
      actionRef = reference
      schemaRevision = revision
    } else {
      actionRef = nil
      schemaRevision = nil
    }
    func signed(_ subject: [String]) -> Bool {
      HMAC<SHA256>.isValidAuthenticationCode(
        permit, authenticating: Data(subject.joined(separator: "\u{0}").utf8), using: key)
    }
    reopenFocus = allowReopen && signed(fields + ["reopenFocus", "true"])
    confirmsField = fieldWrite.map { signed(fields + ["fieldWrite", $0]) } ?? false
    try demand(reopenFocus || confirmsField || signed(fields))
    let op = try Wire.object(bytes)
    try op.fields(["method", "params"])
    let method = try op.string("method")
    params = try op.object("params")
    guard let kind = CUAProtocol.Method(rawValue: method), kind.accepts(params), kind.validCombination(params) else { throw Refusal.forbidden }
    if confirmsField {
      try demand(destination == "client" && kind == .pressKey && params["windowId"] != nil
        && params["key"] as? String == "Enter" && params["useSystemInput"] as? Bool != true
        && (params["modifiers"] as? [String] ?? []).isEmpty)
    }
    try demand(!history || kind == .screenshot)
    try demand(stateBytes == nil || kind == .getState)
    try demand(!allowReopen || (kind == .show && params["windowId"] == nil))
    try demand(!semanticHover || (kind == .mouseMove && params["useSystemInput"] as? Bool != true))
    try demand(!menuPaste || (kind == .paste && (params["format"] as? String ?? "text") == "text"))
    try demand((actionRef != nil) == (destination == "client" && kind == .performAction))
    try demand(!sample || [.getState, .invoke, .performAction, .click].contains(kind))
    launchBinding = kind == .getApp || kind == .launchApp ? sha(permit) : nil
    axBinding = !sample && (kind == .invoke || (kind == .performAction && params["argument"] == nil))
      ? sha(permit) : nil
    self.kind = kind
  }

  package var releasesInput: Bool {
    (kind == .sendKeyEvent || kind == .toggleMouse) && params["direction"] as? String == "up"
  }
}
