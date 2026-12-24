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
}
