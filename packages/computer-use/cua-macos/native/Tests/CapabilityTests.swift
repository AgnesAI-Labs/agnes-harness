import Foundation
import CryptoKit
import XCTest

@testable import CUAFeatures

func signedCall(_ method: String, _ params: Object, operation: String = ref(),
  lease: String = "lab", epoch: Int = 1, tool: String = "read-1") throws -> MethodCall {
  let key = SymmetricKey(size: .bits256)
  let bytes = try JSONSerialization.data(withJSONObject: ["method": method, "params": params] as Object)
  let fields = ["agh-method-v2", "client", "test", lease, operation, tool, "1", String(epoch), sha(bytes)]
  let mac = HMAC<SHA256>.authenticationCode(for: Data(fields.joined(separator: "\u{0}").utf8), using: key)
  return try MethodCall([
    "request": String(decoding: bytes, as: UTF8.self), "grantRevision": 1, "cancelEpoch": epoch,
    "operationId": operation, "toolUseId": tool, "permit": Data(mac).base64EncodedString(),
  ], connection: "test", lease: lease, key: key)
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
  func testSharedContract() throws {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    let vectors = try ["../../test/mac-contract.json", "../../../cua-testkit/test/mac-read.json"]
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

  func testReopenRequiresAnExplicitSignedAppShow() throws {
    let key = SymmetricKey(size: .bits256)
    func call(_ allowed: Any?, signed: Bool, window: Bool = false, method: String = "show") throws -> MethodCall {
      let operation = ref()
      var params = ["appHandle": "app"]
      if window { params["windowId"] = "window" }
      let request = try JSONSerialization.data(withJSONObject: ["method": method, "params": params] as Object)
      var fields = ["agh-method-v2", "client", "conn", "lease", operation, "show", "1", "0", sha(request)]
      if signed { fields += ["allowReopen", "true"] }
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
