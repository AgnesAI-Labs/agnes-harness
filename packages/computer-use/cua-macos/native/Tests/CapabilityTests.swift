import Foundation
import CryptoKit
import XCTest

@testable import CUAFeatures

func signedCall(_ method: String, _ params: Object, operation: String = ref(),
  lease: String = "lab", epoch: Int = 1, tool: String = "read-1", names: [String]? = nil) throws -> MethodCall {
  var binding: Object = [:]
  if method == "performAction" {
    let current = try names ?? [params.string("action")]
    binding["actionRef"] = try MethodCall.actionReference(lease: lease, params: params, names: current)
    binding["schemaRevision"] = "macos-ax-1"
  }
  return try signedPayload(method, params, binding: binding,
    operation: operation, lease: lease, epoch: epoch, tool: tool)
}

extension Desktop {
  @discardableResult
  func perform(_ method: String, _ fields: Object, tool: String = "read-1") throws -> Object {
    let params = fields.merging(["appHandle": instance]) { old, _ in old }
    let call = try signedCall(method, params, tool: tool)
    let result = try operate(call, lease: "lab", deadline: .now + .seconds(5),
      check: { try self.access.check("lab", 1) })
    return try XCTUnwrap(result as? Object)
  }
}

final class CapabilityTests: XCTestCase {
  func testSharedOperationResultsAgainstSignedMacRequests() throws {
    let vectors = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../cua-windows/test/vectors.jsonl")
    var tested = Set<String>()
    for (i, line) in try String(contentsOf: vectors, encoding: .utf8).split(separator: "\n").enumerated() {
      let vector = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [Any])
      guard vector[0] as? String == "OperationResult" else { continue }
      let pair = try XCTUnwrap(vector[2] as? [Object])
      let call = try signedCall(pair[0].string("method"), pair[0].object("params"))
      // A Windows-only refusal of pagination is not a shared refusal.
      if pair[1]["nextCursor"] != nil {
        XCTAssertNoThrow(try call.validateReply(pair[1]))
        continue
      }
      let expected = try XCTUnwrap(vector[1] as? Bool)
      let accepted = (try? call.validateReply(pair[1])) != nil
      XCTAssertEqual(accepted, expected, "vector \(i + 1)")
      tested.insert("\(call.method)-\(expected)")
    }
    for method in ["wait", "show", "scroll", "getState", "moveWindow"] {
      XCTAssertTrue(tested.contains("\(method)-true") && tested.contains("\(method)-false"))
    }
  }

  func testSharedContract() throws {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    let vectors = try ["../../../cua-testkit/vectors/methods.json", "../../../cua-testkit/vectors/state-read.json"]
      .flatMap { path in
        let data = try Data(contentsOf: root.appendingPathComponent(path))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[Any]])
      }
    XCTAssertGreaterThanOrEqual(vectors.count, 64)
    var seen = Set<String>()
    for vector in vectors {
      let op = try XCTUnwrap(vector[1] as? Object)
      let method = try op.string("method")
      let params = try op.object("params")
      if vector[0] as? String == "allow" {
        XCTAssertEqual(try signedCall(method, params).method, method)
        seen.insert(method)
      } else {
        XCTAssertThrowsError(try signedCall(method, params), method)
      }
      XCTAssertThrowsError(try signedCall(method, params.merging(["planId": "injected"]) { $1 }))
    }
    XCTAssertEqual(seen, Set(CUAProtocol.Method.allCases.map(\.rawValue)))
  }

  func testRejectsOldFramesAndRawActions() throws {
    for method in ["probe", "discover", "prepare", "execute", "observe", "list_windows"] {
      XCTAssertThrowsError(try signedCall(method, [:]))
      let h: Object = ["v": 2, "connection": "c", "requestId": "r", "seq": 1,
        "method": method, "timeoutMs": 100, "leaseId": "l"]
      let frame: Object = ["kind": "request", "header": h, "payload": Object()]
      XCTAssertThrowsError(try Wire.request(JSONSerialization.data(withJSONObject: frame), 1))
    }
  }

  func testActionReferenceMatchesTypeScriptAndRequiresExactLiveMembership() throws {
    let params: Object = [
      "appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e", "action": "AXPress",
    ]
    let names = ["AXPress", "AXPick"]
    let expected = "2a4fc68b351eda226a63d537d532e67ffa63ccc362c6016a6effd2dee956798f"
    let call = try signedCall("performAction", params, lease: "lease", names: names)
    XCTAssertEqual(call.actionRef, expected)
    XCTAssertEqual(call.schemaRevision, "macos-ax-1")
    XCTAssertEqual(try MethodCall.actionReference(lease: "lease", params: params, names: names.reversed()), expected)
    XCTAssertNotEqual(try MethodCall.actionReference(lease: "other", params: params, names: names), expected)
    for key in ["appHandle", "windowId", "snapshotId", "elementId", "action"] {
      var changed = params
      changed[key] = key == "action" ? "AXPick" : "other"
      XCTAssertNotEqual(try MethodCall.actionReference(lease: "lease", params: changed, names: names), expected)
    }
    XCTAssertNotEqual(try MethodCall.actionReference(lease: "lease", params: params, names: names + ["Extra"]), expected)
    for invalid in [[], ["AXPick"], ["axpress"], names + [""], names + ["AXPick"], names + ["AX预览"]] {
      XCTAssertThrowsError(try MethodCall.actionReference(lease: "lease", params: params, names: invalid))
    }
    var noWindow = params
    noWindow.removeValue(forKey: "windowId")
    XCTAssertEqual(try signedCall("performAction", noWindow, lease: "lease").actionRef,
      "aec5887c373a355f5727b0f4e4b8af2d56fa554087d5b868f01dd818d047b116")
    noWindow["windowId"] = NSNull()
    XCTAssertThrowsError(try MethodCall.actionReference(lease: "lease", params: noWindow, names: names))
    let unicode: Object = [
      "appHandle": "app/示例", "windowId": "w1", "snapshotId": "s1", "elementId": "e1", "action": "VendorPreview",
    ]
    XCTAssertEqual(try MethodCall.actionReference(lease: "lease/1", params: unicode,
      names: ["VendorPreview", "AXPress", "AXPick"]),
      "7530b8f75126ac9491535f8abd5b062eb8ba66adeaf6d1c1c59c07f9c766f2d1")
  }

  func testOnlyClientPerformActionRequiresBothSignedBindingFields() throws {
    let params: Object = [
      "appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e", "action": "AXPress",
    ]
    let ref = "2a4fc68b351eda226a63d537d532e67ffa63ccc362c6016a6effd2dee956798f"
    let revision = "macos-ax-1"
    let binding: Object = ["actionRef": ref, "schemaRevision": revision]
    func call(
      _ extra: Object, signed: [String]? = nil, destination: String? = nil, method: String = "performAction"
    ) throws -> MethodCall {
      let input = method == "getActionSchema" ? ["action": "AXPress"] : params
      return try signedPayload(method, input, binding: extra, signed: signed, destination: destination)
    }
    XCTAssertNoThrow(try call(binding))
    XCTAssertThrowsError(try call([:]))
    XCTAssertThrowsError(try call(["actionRef": ref]))
    XCTAssertThrowsError(try call(["schemaRevision": revision]))
    XCTAssertThrowsError(try call(binding, signed: []))
    XCTAssertThrowsError(try call(binding, signed: ["schemaRevision", revision, "actionRef", ref]))
    XCTAssertThrowsError(try call(binding, signed: ["actionRef", ref, "schemaRevision", "macos-ax-2"]))
    XCTAssertThrowsError(try call(binding, signed: ["actionRef", String(repeating: "0", count: 64),
      "schemaRevision", revision]))
    for invalid: Any in [ref.uppercased(), String(ref.dropLast()), ref + "0", String(repeating: "g", count: 64),
      NSNull(), 0] {
      XCTAssertThrowsError(try call(["actionRef": invalid, "schemaRevision": revision]))
    }
    for invalid: Any in ["macos-ax-2", "macos-ax-1 ", "MACOS-AX-1", NSNull(), 1] {
      XCTAssertThrowsError(try call(["actionRef": ref, "schemaRevision": invalid]))
    }
    let sample = try call([:], destination: "sample")
    XCTAssertTrue(sample.sample)
    XCTAssertNil(sample.actionRef)
    XCTAssertNil(sample.schemaRevision)
    XCTAssertThrowsError(try call(binding, destination: "sample"))
    XCTAssertThrowsError(try call(["actionRef": ref], destination: "sample"))
    XCTAssertThrowsError(try call(["schemaRevision": revision], destination: "sample"))
    XCTAssertNil(try call([:], method: "getActionSchema").actionRef)
    XCTAssertThrowsError(try call(binding, method: "getActionSchema"))
    XCTAssertThrowsError(try call(["actionRef": ref], method: "getActionSchema"))
    XCTAssertThrowsError(try call(["schemaRevision": revision], method: "getActionSchema"))
    let screenshot: Object = ["appHandle": "a", "windowId": "w"]
    XCTAssertTrue(try signedPayload("screenshot", screenshot, binding: [:], destination: "history").history)
    XCTAssertThrowsError(try signedPayload("screenshot", screenshot, binding: binding, destination: "history"))
    XCTAssertThrowsError(try signedCall("performAction", params.merging(binding) { $1 }))
  }

  func testMenuPasteRequiresTheSignedTextRoute() throws {
    let params: Object = ["appHandle": "a", "windowId": "w", "text": "draft"]
    let flag: Object = ["menuPaste": true]
    let fields = ["menuPaste", "true"]
    XCTAssertTrue(try signedPayload("paste", params, binding: flag, signed: fields).menuPaste)
    XCTAssertFalse(try signedCall("paste", params).menuPaste)
    XCTAssertThrowsError(try signedPayload("paste", params, binding: flag))
    XCTAssertThrowsError(try signedPayload("paste", params, binding: [:], signed: fields))
    XCTAssertThrowsError(try signedPayload("paste", params, binding: flag, signed: fields, destination: "sample"))
    XCTAssertThrowsError(try signedPayload("paste", params.merging(["format": "html"]) { $1 },
      binding: flag, signed: fields))
    XCTAssertThrowsError(try signedPayload("typeText", params, binding: flag, signed: fields))
    XCTAssertThrowsError(try signedPayload("paste", params, binding: ["menuPaste": 1], signed: fields))
  }

  func testHoverProofIsScopedToOneOrdinaryMouseMove() throws {
    let params: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e"]
    let hover: Object = ["semanticHover": true]
    let fields = ["semanticHover", "true"]
    XCTAssertTrue(try signedPayload("mouseMove", params, binding: hover, signed: fields).semanticHover)
    XCTAssertFalse(try signedCall("mouseMove", params).semanticHover)
    XCTAssertThrowsError(try signedPayload("mouseMove", params, binding: hover))
    XCTAssertThrowsError(try signedPayload("mouseMove", params, binding: hover, signed: fields, destination: "sample"))
    XCTAssertThrowsError(try signedPayload("click", params, binding: hover, signed: fields))
    XCTAssertThrowsError(try signedPayload("mouseMove", params.merging(["useSystemInput": true]) { $1 },
      binding: hover, signed: fields))
    XCTAssertThrowsError(try signedPayload("mouseMove", params, binding: ["semanticHover": 1], signed: fields))
  }

  func testReopenRequiresAnExplicitSignedAppShow() throws {
    let key = SymmetricKey(size: .bits256)
    func call(_ allowed: Any?, signed: Bool, window: Bool = false, focus: Bool = false, method: String = "show") throws -> MethodCall {
      let operation = ref()
      var params = ["appHandle": "app"]
      if window { params["windowId"] = "window" }
      let request = try JSONSerialization.data(withJSONObject: ["method": method, "params": params] as Object)
      var fields = ["agh-method-v2", "client", "conn", "lease", operation, "show", "1", "0", sha(request)]
      if signed { fields += ["allowReopen", "true"] }
      if focus { fields += ["reopenFocus", "true"] }
      let proof = HMAC<SHA256>.authenticationCode(for: Data(fields.joined(separator: "\u{0}").utf8), using: key)
      var payload: Object = [
        "request": String(decoding: request, as: UTF8.self), "grantRevision": 1, "cancelEpoch": 0,
        "operationId": operation, "toolUseId": "show", "permit": Data(proof).base64EncodedString(),
      ]
      payload["allowReopen"] = allowed
      return try MethodCall(payload, connection: "conn", lease: "lease", key: key)
    }
    XCTAssertFalse(try call(nil, signed: false).allowReopen)
    XCTAssertTrue(try call(true, signed: true).allowReopen)
    XCTAssertFalse(try call(true, signed: true).reopenFocus)
    XCTAssertTrue(try call(true, signed: true, focus: true).reopenFocus)
    XCTAssertThrowsError(try call(nil, signed: false, focus: true))
    XCTAssertThrowsError(try call(true, signed: true, window: true, focus: true))
    XCTAssertThrowsError(try call(1, signed: true))
    XCTAssertThrowsError(try call(true, signed: false))
    XCTAssertThrowsError(try call(nil, signed: true))
    XCTAssertThrowsError(try call(true, signed: true, window: true))
    XCTAssertThrowsError(try call(true, signed: true, method: "activate"))
  }

  func testPageBudgetIsSignedAndScopedToClientStateReads() throws {
    let key = SymmetricKey(size: .bits256)
    func read(_ amount: Any, signed: Int, method: String = "getState", sample: Bool = false) throws -> MethodCall {
      let operation = ref()
      let request = try JSONSerialization.data(withJSONObject: [
        "method": method, "params": ["appHandle": "app", "windowId": "window"],
      ] as Object)
      let fields = ["agh-method-v2", sample ? "sample" : "client", "conn", "lease", operation,
        "read", "1", "0", sha(request), "stateBytes", String(signed)]
      let proof = HMAC<SHA256>.authenticationCode(for: Data(fields.joined(separator: "\u{0}").utf8), using: key)
      var payload: Object = [
        "request": String(decoding: request, as: UTF8.self), "grantRevision": 1, "cancelEpoch": 0,
        "operationId": operation, "toolUseId": "read", "permit": Data(proof).base64EncodedString(),
        "stateBytes": amount,
      ]
      if sample { payload["destination"] = "sample" }
      return try MethodCall(payload, connection: "conn", lease: "lease", key: key)
    }
    for bound in [1, 4096, 1_048_576] {
      XCTAssertEqual(try read(bound, signed: bound).stateBytes, bound)
    }
    XCTAssertThrowsError(try read(8192, signed: 4096))
    XCTAssertThrowsError(try read(0, signed: 0))
    XCTAssertThrowsError(try read(1_048_577, signed: 1_048_577))
    XCTAssertThrowsError(try read(true, signed: 1))
    XCTAssertThrowsError(try read(4096, signed: 4096, method: "screenshot"))
    XCTAssertThrowsError(try read(4096, signed: 4096, sample: true))
  }
}

// Sign the wire fields independently of the parser, including malformed test inputs.
private func signedPayload(
  _ method: String, _ params: Object, binding: Object, signed: [String]? = nil, destination: String? = nil,
  operation: String = ref(), lease: String = "lease", epoch: Int = 1, tool: String = "read-1"
) throws -> MethodCall {
  let key = SymmetricKey(size: .bits256)
  let bytes = try JSONSerialization.data(withJSONObject: ["method": method, "params": params] as Object)
  var fields = ["agh-method-v2", destination ?? "client", "test", lease, operation, tool, "1", String(epoch), sha(bytes)]
  if let signed {
    fields += signed
  } else {
    for name in ["actionRef", "schemaRevision"] {
      if let value = binding[name] as? String { fields += [name, value] }
    }
  }
  let mac = HMAC<SHA256>.authenticationCode(for: Data(fields.joined(separator: "\u{0}").utf8), using: key)
  var payload: Object = [
    "request": String(decoding: bytes, as: UTF8.self), "grantRevision": 1, "cancelEpoch": epoch,
    "operationId": operation, "toolUseId": tool, "permit": Data(mac).base64EncodedString(),
  ]
  payload["destination"] = destination
  return try MethodCall(payload.merging(binding) { $1 }, connection: "test", lease: lease, key: key)
}
