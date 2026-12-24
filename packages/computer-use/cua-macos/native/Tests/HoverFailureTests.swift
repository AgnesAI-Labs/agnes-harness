import CryptoKit
import XCTest

@testable import CUAFeatures

final class HoverFailureTests: XCTestCase {
  func testHoverRefusalAndUncertainWritesHaveDifferentCodes() {
    XCTAssertEqual(DiagnosticSession.failureCode(AXHoverUnavailable()), "UNSUPPORTED")
    XCTAssertEqual(DiagnosticSession.failureCode(Refusal.unconfirmed), "UNKNOWN_OUTCOME")
    XCTAssertEqual(DiagnosticSession.failureCode(Refusal.cleanupFailed), "CLEANUP_FAILED")
    XCTAssertEqual(DiagnosticSession.failureCode(Refusal.stale), "STALE_TARGET")
    XCTAssertEqual(DiagnosticSession.failureCode(Refusal.unavailable), "UNAVAILABLE")
  }

  private func call(_ method: String, semantic: Bool = false, signed: Bool = false) throws -> MethodCall {
    let key = SymmetricKey(size: .bits256)
    let op = ref()
    var params = ["appHandle": "app", "windowId": "w", "elementId": "e", "snapshotId": "s"]
    if method == "selectText" { params["text"] = "aa" }
    let body = try JSONSerialization.data(withJSONObject: ["method": method, "params": params] as Object)
    var fields = ["agh-method-v2", "client", "c", "lease", op, "t", "1", "2", sha(body)]
    if signed { fields += ["semanticHover", "true"] }
    let mac = HMAC<SHA256>.authenticationCode(for: Data(fields.joined(separator: "\u{0}").utf8), using: key)
    var payload: Object = [
      "request": String(decoding: body, as: UTF8.self), "toolUseId": "t", "operationId": op,
      "permit": Data(mac).base64EncodedString(), "grantRevision": 1, "cancelEpoch": 2,
    ]
    if semantic { payload["semanticHover"] = true }
    return try MethodCall(payload, connection: "c", lease: "lease", key: key)
  }

  func testOnlyVerifiedSelectTextCanAttestToLiteralMatchFailure() throws {
    let request = try call("selectText")
    for (value, detail) in [("AA", "TEXT_NOT_FOUND"), ("aaa", "AMBIGUOUS_TEXT")] {
      XCTAssertThrowsError(try TextWrite.selection(request.params, in: value)) { error in
        let fields = DiagnosticSession.failureFields(error, method: "operate") { request }
        XCTAssertEqual(Set(fields.keys), ["ok", "phase", "retryableRead", "code", "detail"])
        XCTAssertEqual(fields["phase"] as? String, "operate")
        XCTAssertEqual(fields["retryableRead"] as? Bool, false)
        XCTAssertEqual(fields["ok"] as? Bool, false)
        XCTAssertEqual(fields["code"] as? String, "AMBIGUOUS")
        XCTAssertEqual(fields["detail"] as? String, detail)
        XCTAssertNil(DiagnosticSession.failureFields(error, method: "open") { request }["detail"])
        XCTAssertNil(DiagnosticSession.failureFields(error, method: "operate") { try self.call("click") }["detail"])
        XCTAssertNil(DiagnosticSession.failureFields(error, method: "operate") {
          try self.call("selectText", signed: true)
        }["detail"])
      }
    }
    for cause in [Refusal.ambiguous, .stale, .unconfirmed, .forbidden] {
      let fields = DiagnosticSession.failureFields(cause, method: "operate") { request }
      XCTAssertNil(fields["detail"])
      XCTAssertEqual(fields["code"] as? String, DiagnosticSession.failureCode(cause))
    }
  }

  func testOnlyVerifiedSemanticMoveCanCarryTheDetail() throws {
    let error = AXHoverUnavailable()
    let refusal = DiagnosticSession.failureFields(error, method: "operate") {
      try call("mouseMove", semantic: true, signed: true)
    }
    XCTAssertEqual(Set(refusal.keys), ["ok", "phase", "retryableRead", "code", "detail"])
    XCTAssertEqual(refusal["ok"] as? Bool, false)
    XCTAssertEqual(refusal["retryableRead"] as? Bool, false)
    XCTAssertEqual(refusal["phase"] as? String, "operate")
    XCTAssertEqual(refusal["code"] as? String, "UNSUPPORTED")
    XCTAssertEqual(refusal["detail"] as? String, "HOVER_UNAVAILABLE")
    for (method, semantic, signed) in [
      ("click", false, false), ("mouseMove", false, false), ("mouseMove", true, false),
    ] {
      let rejected = DiagnosticSession.failureFields(error, method: "operate") {
        try call(method, semantic: semantic, signed: signed)
      }
      XCTAssertNil(rejected["detail"])
      XCTAssertNotEqual(rejected["code"] as? String, "UNSUPPORTED")
    }
    for (phase, cause, code) in [
      ("open", error as Error, "UNAVAILABLE"), ("operate", Refusal.forbidden, "DENIED"),
      ("operate", Refusal.unconfirmed, "UNKNOWN_OUTCOME"),
    ] {
      let fields = DiagnosticSession.failureFields(cause, method: phase) {
        XCTFail("Unrelated errors must not decode another request")
        throw Refusal.forbidden
      }
      XCTAssertNil(fields["detail"])
      XCTAssertEqual(fields["phase"] as? String, phase)
      XCTAssertEqual(fields["code"] as? String, code)
    }
  }
}
