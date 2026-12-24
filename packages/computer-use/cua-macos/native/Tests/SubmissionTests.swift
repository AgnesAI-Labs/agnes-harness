import AppKit
import XCTest

@testable import CUAFeatures

final class SubmissionTests: XCTestCase {
  func testUnboundFieldsAndDuplicateKeysCannotDisappearDuringDecode() throws {
    let message = ReceiverState.Message(
      nonce: UUID().uuidString, account: "actor", recipient: "id", recipientKind: "person",
      content: "hello", contentRevision: 3, attachments: 0)
    let state = ReceiverState(message: message, sequence: 1, status: "accepted")
    let bytes = try JSONEncoder().encode(state)
    XCTAssertEqual(ReceiverState.read(bytes.base64EncodedString()), state)
    var row = try Wire.object(bytes)
    for extra in ["quote", "mentions", "recipients", "preedit"] {
      var fields = try row.object("message")
      fields[extra] = ["other"]
      row["message"] = fields
      XCTAssertNil(
        ReceiverState.read(try JSONSerialization.data(withJSONObject: row).base64EncodedString()))
    }
    let duplicate = Data("{\"status\":\"accepted\",".utf8) + bytes.dropFirst()
    XCTAssertNil(ReceiverState.read(duplicate.base64EncodedString()))
  }

  func testByteExactReadbackAndMonotonicRevision() throws {
    func state(_ content: String, _ version: Int, _ sequence: Int, _ status: String)
      -> ReceiverState
    {
      let message = ReceiverState.Message(
        nonce: "one", account: "actor", recipient: "id", recipientKind: "group",
        content: content, contentRevision: version, attachments: 0)
      return ReceiverState(message: message, sequence: sequence, status: status)
    }
    let draft = state("é", 2, 10, "draft")
    XCTAssertEqual(try state("é", 2, 11, "accepted").proof(after: draft), "accepted")
    XCTAssertEqual(try state("é", 2, 11, "local_echo").proof(after: draft), "local_echo")
    for other in [
      state("e\u{301}", 2, 11, "accepted"), state("é", 4, 11, "accepted"),
      state("é", 2, 10, "accepted"), state("é", 2, 12, "accepted"),
      state("é", 2, 11, "pending"),
    ] {
      XCTAssertThrowsError(try other.proof(after: draft))
    }
  }
  #if DEBUG
    func testIsolatedButtonDeliversOnceAndDistinguishesLocalEcho() throws {
      XCTAssertTrue(Thread.isMainThread)
      _ = NSApplication.shared
      for echo in [true, false] {
        let receiver = SampleReceiver(echoOnly: echo)
        let button = receiver.button()
        let draft = try XCTUnwrap(ReceiverState.read(button.accessibilityIdentifier()))
        XCTAssertEqual(draft.status, "draft")
        XCTAssertTrue(draft.matchesFixture)
        XCTAssertFalse(ReceiverState(message: draft.message, sequence: 1, status: "draft").matchesFixture)
        XCTAssertThrowsError(try draft.proof(after: draft))
        XCTAssertEqual(receiver.deliveries, 0)
        button.performClick(nil)
        let result = try XCTUnwrap(ReceiverState.read(button.accessibilityIdentifier()))
        XCTAssertEqual(try result.proof(after: draft), echo ? "local_echo" : "accepted")
        XCTAssertEqual(receiver.inbox, echo ? [] : [draft.message])
        let duplicate = ReceiverState(message: draft.message, sequence: 2, status: "accepted")
        XCTAssertThrowsError(try duplicate.proof(after: draft))
        let other = SampleReceiver()
        let unrelated = try XCTUnwrap(ReceiverState.read(other.button().accessibilityIdentifier()))
        XCTAssertThrowsError(try result.proof(after: unrelated))
        XCTAssertFalse(button.isEnabled)
        button.performClick(nil)
        XCTAssertEqual(receiver.deliveries, 1)
      }
    }
  #endif
}
