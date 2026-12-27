import CryptoKit
import Transfer
import XCTest

@testable import CUAFeatures

final class ChannelTests: XCTestCase {
  // Produced independently with the Host's Node hkdfSync/createCipheriv.
  private let vector = Data(
    #"{"seq":1,"body":"rhunP3HsHNvvopA9LD1AjyoSwk0=","tag":"psL0Oc6krHsfvsj9XYO4vw=="}"#.utf8)
  private func lane(_ channel: Channel) -> AuthenticatedLane {
    AuthenticatedLane(
      key: SymmetricKey(data: Data(repeating: 1, count: 32)),
      transcript: Data(repeating: 2, count: 32), channel: channel)
  }
  func testDirectionSequenceAndIntegrity() throws {
    let work = lane(.work)
    let plain = try work.open(vector)
    XCTAssertEqual(String(decoding: plain, as: UTF8.self), #"{"sample":"payload"}"#)
    let response = try work.seal(plain)
    XCTAssertEqual(response.prefix(4).reduce(0) { $0 * 256 + Int($1) }, response.count - 4)
    XCTAssertThrowsError(try lane(.work).open(response.dropFirst(4)))
    XCTAssertThrowsError(try lane(.control).open(vector))
    XCTAssertThrowsError(try work.open(vector))
    XCTAssertThrowsError(try work.seal(plain))
    var altered = vector
    altered[17] ^= 1
    let invalid = lane(.work)
    XCTAssertThrowsError(try invalid.open(altered))
    XCTAssertThrowsError(try invalid.open(vector))
  }

  func testSealedEnvelopeMustFitAndFailedSealDoesNotConsumeSequence() throws {
    let work = lane(.work)
    let tooLargeAfterEncoding = Data(repeating: 65, count: 192 * 1024)
    XCTAssertThrowsError(try work.seal(tooLargeAfterEncoding))
    let packet = try work.seal(Data("{}".utf8))
    let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: packet.dropFirst(4)) as? [String: Any])
    XCTAssertEqual(envelope["seq"] as? Int, 1)

    for count in [128 * 1024, 2 * 1024 * 1024] {
      let data = Data(repeating: 251, count: count).base64EncodedString()
      let result = ["data": data, "mimeType": "image/png"]
      let reply: [String: Any] = ["kind": "response", "ok": true, "seq": 7,
        "requestId": "capture", "payload": ["result": result]]
      var joined = ""
      var parts = 0
      try DiagnosticSession.sendReply(reply) { plain in
        let packet = try work.seal(plain)
        XCTAssertLessThanOrEqual(packet.count - 4, 256 * 1024)
        let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: plain) as? [String: Any])
        XCTAssertEqual(frame["seq"] as? Int, 7)
        XCTAssertEqual(frame["requestId"] as? String, "capture")
        let payload = try XCTUnwrap(frame["payload"] as? [String: Any])
        let chunk = try XCTUnwrap(payload["result"] as? [String: Any])
        if let part = chunk["screenshotPart"] as? String {
          XCTAssertEqual(chunk["index"] as? Int, parts)
          parts += 1
          joined += part
        } else {
          XCTAssertEqual(chunk["mimeType"] as? String, "image/png")
          joined += try XCTUnwrap(chunk["data"] as? String)
        }
      }
      XCTAssertEqual(parts == 0, count == 128 * 1024)
      XCTAssertTrue(joined == data)
    }
  }

  func testResultByteLimitFitsWorkPayloadAndSealedResponseExactly() throws {
    func json(_ value: Any) throws -> Data {
      try JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes])
    }
    for seq in [-1, 0, 9_007_199_254_740_992] {
      XCTAssertThrowsError(try AuthenticatedLane.resultByteLimit(requestID: "r", sequence: seq))
    }
    let escaped = String(repeating: "界", count: 1000) + "\"/\\"
    for (id, seq) in [("r", 1), (escaped, 1), (escaped, 10)] {
      let header: Object = [
        "v": 2, "method": "operate", "requestId": id, "seq": seq, "timeoutMs": 5000,
        "connection": "c", "leaseId": "lease",
      ]
      let request: Object = ["kind": "request", "header": header, "payload": Object()]
      let (_, _, base) = try Wire.request(json(request), seq)
      let limit = try AuthenticatedLane.resultByteLimit(requestID: id, sequence: seq)
      func response(_ size: Int) throws -> (payloadBytes: Int, data: Data) {
        let value = [String(repeating: "x", count: size - #"[""]"#.utf8.count)]
        XCTAssertEqual(try json(value).count, size)
        let payload = ["result": value]
        var frame = base
        frame["payload"] = payload
        return try (json(payload).count, json(frame))
      }
      let work = lane(.work)
      for _ in 1..<seq { _ = try work.seal(Data("{}".utf8)) }
      let exact = try response(limit)
      let over = try response(limit + 1)
      XCTAssertLessThan(exact.payloadBytes, 190 * 1024)
      XCTAssertLessThanOrEqual(exact.data.count, 256 * 1024)
      if id == escaped {
        XCTAssertLessThan(over.payloadBytes, 190 * 1024)
        XCTAssertThrowsError(try work.seal(over.data)) { error in
          XCTAssertEqual(error as? Refusal, .unavailable)
        }
      } else {
        XCTAssertEqual(over.payloadBytes, 190 * 1024)
      }
      let packet = try work.seal(exact.data)
      XCTAssertLessThanOrEqual(packet.count - 4, 256 * 1024)
      if id == escaped && seq == 1 { XCTAssertEqual(packet.count - 4, 256 * 1024) }
    }
  }

  func testRejectWrongHostProof() throws {
    let pairing = try Pairing(
      secret: Data(repeating: 1, count: 32), firstHello: Data("fixture".utf8),
      challenge: String(repeating: "a", count: 64), arch: "arm64", device: "test", desktop: "test")
    XCTAssertThrowsError(try pairing.finish(hostProof: Data(repeating: 0, count: 32)))
  }
}

extension ChannelTests {
  func testRejectsUnknownFieldsDuplicateKeysAndOutOfRangeNumbers() throws {
    let ping =
      #"{"kind":"request","payload":{},"header":{"v":2,"method":"ping","seq":1,"timeoutMs":5000,"requestId":"r","connection":"c"}}"#
    _ = try Wire.request(Data(ping.utf8), 1)
    for replacement in [
      #""seq":1,"\u0073eq":1"#, #""seq":1,"path":"/""#, #""seq":9007199254740992"#, #""seq":true"#,
      #""seq":1e0"#,
    ] {
      let value = ping.replacingOccurrences(of: #""seq":1"#, with: replacement)
      XCTAssertThrowsError(try Wire.request(Data(value.utf8), 1))
    }
    XCTAssertThrowsError(try Wire.request(Data(ping.utf8), 2))
    for method in ["turn.begin", "turn.end", "feedback.preference", "feedback.keepAlive"] {
      var header = try Wire.object(Data(ping.utf8)).object("header")
      header["method"] = method
      var payload: Object = ["turn": "test-turn"]
      if method == "turn.begin" || method == "feedback.preference" { payload["animation"] = true }
      func parse() throws {
        let bytes = try JSONSerialization.data(withJSONObject: [
          "kind": "request", "header": header, "payload": payload,
        ])
        _ = try Wire.request(bytes, 1)
      }
      XCTAssertThrowsError(try parse())
      header["leaseId"] = "lease"
      try parse()
      payload["turn"] = "a/b"
      XCTAssertThrowsError(try parse())
      payload["turn"] = "test-turn"
      payload["animation"] = 1
      XCTAssertThrowsError(try parse())
    }
  }
}

extension ChannelTests {
  func testRejectedTransferClosesEveryReceivedDescriptor() throws {
    var sockets: [Int32] = [-1, -1]
    try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
    defer { close(sockets[0]); close(sockets[1]) }
    let pipe = Pipe()
    XCTAssertTrue(agh_send_lanes(sockets[0], [pipe.fileHandleForWriting.fileDescriptor], 1))
    try pipe.fileHandleForWriting.close()
    var lanes: [Int32] = [-1, -1]
    XCTAssertFalse(agh_receive_lanes(sockets[1], &lanes, 2))
    var event = pollfd(fd: pipe.fileHandleForReading.fileDescriptor, events: Int16(POLLIN), revents: 0)
    XCTAssertEqual(poll(&event, 1, 100), 1, "rejected connection retained a writer")
  }
}

extension ChannelTests {
  func testTargetExitEndsOnlyTheBindingSignalAndKeepsControlForCleanup() throws {
    var pair: [Int32] = [-1, -1]
    try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
    defer { close(pair[0]) }
    let control = Pipe()
    let context = ConnectionContext(channels: [5: pair[1], 3: dup(control.fileHandleForWriting.fileDescriptor)],
      host: getpid(), scheduler: RequestScheduler())
    defer { context.cancel() }
    let fence = SessionFence(activity: { 0 })
    try context.protect(fence)
    try fence.open("bound", 1)
    let input = Pipe()
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/bin/cat")
    child.standardInput = input
    child.standardOutput = FileHandle.nullDevice
    try child.run()
    defer { try? input.fileHandleForWriting.close(); child.waitUntilExit() }
    let pid = child.processIdentifier
    let start = try XCTUnwrap(ProcessRef.started(pid))
    XCTAssertThrowsError(try context.watchTarget(pid, launched: start &+ 1))
    try context.watchTarget(pid, launched: start)
    var event = pollfd(fd: pair[0], events: Int16(POLLIN), revents: 0)
    XCTAssertEqual(poll(&event, 1, 0), 0)
    try input.fileHandleForWriting.close()
    guard poll(&event, 1, 2000) == 1 else { return XCTFail("missing target exit") }
    var byte: UInt8 = 0
    XCTAssertEqual(read(pair[0], &byte, 1), 0)
    XCTAssertThrowsError(try fence.check("bound"))
    XCTAssertEqual(try fence.stop("bound", epoch: nil)["cleanup"] as? String, "clear")
    try context.file(3).write(contentsOf: Data([7]))
    XCTAssertEqual(try control.fileHandleForReading.read(upToCount: 1), Data([7]))
    XCTAssertFalse(context.expired)
  }

  func testIsolationAfterHandshakeRefusesNewConnection() throws {
    let server = SharedHelperServer()
    let context = ConnectionContext(channels: [:], host: getpid(), scheduler: server.scheduler)
    let ticket = try server.scheduler.enter("previous", deadline: .now + .seconds(1))
    server.scheduler.leave(ticket, isolated: true)
    XCTAssertThrowsError(try server.accept(context))
    XCTAssertTrue(server.scheduler.unsafe)
  }

  func testTwoClientsOneRuntime() throws {
    let endpoint = try SharedEndpoint(root: FileManager.default.temporaryDirectory.path,
      audit: 1, digest: ref())
    defer { try? FileManager.default.removeItem(atPath: endpoint.directory) }
    let listener = try endpoint.socket(listening: true)
    defer { close(listener) }
    let starts = expectation(description: "one publisher for two simultaneous brokers")
    starts.assertForOverFulfill = true
    DispatchQueue.concurrentPerform(iterations: 2) { _ in
      do {
        try endpoint.withStartupLock(until: .now + .seconds(2)) {
          if try endpoint.readReady() == nil {
            _ = try endpoint.publish()
            starts.fulfill()
          }
        }
      } catch { XCTFail("startup failed: \(error)") }
    }
    wait(for: [starts], timeout: 1)
    let ready = try XCTUnwrap(endpoint.readReady())
    let server = SharedHelperServer()
    func client() throws -> (ConnectionContext, FileHandle, FileHandle) {
      let found = try XCTUnwrap(endpoint.readReady())
      XCTAssertEqual(found.pid, ready.pid)
      XCTAssertEqual(found.instanceId, ready.instanceId)
      let sender = try endpoint.socket(listening: false)
      let broker = FileHandle(fileDescriptor: sender, closeOnDealloc: true)
      let receiver = accept(listener, nil, nil)
      try demand(receiver >= 0)
      var transferred = false
      defer { if !transferred { close(receiver) } }
      let request = try LocalHandshake(sender, runtime: found.binding, command: "--desktop-session")
      let response = try LocalHandshake(receiver, runtime: ready.binding, command: "--desktop-session")
      let status = ["screen": false, "accessibility": false, "locked": true, "inputMonitoring": false]
      let done = expectation(description: "private handshake")
      DispatchQueue.global().async {
        defer { done.fulfill() }
        do { try response.respond { status } } catch { XCTFail("handshake failed") }
      }
      XCTAssertEqual(try request.query(), status)
      wait(for: [done], timeout: 2)
      let lanes = try IndependentLaunch.lanes("--desktop-session")
      var send = [Int32]()
      var hosts = [FileHandle]()
      defer { for fd in send { close(fd) } }
      for _ in lanes {
        var sockets: [Int32] = [-1, -1]
        try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
        send.append(sockets[0])
        hosts.append(FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true))
      }
      try demand(agh_send_lanes(sender, send, Int32(send.count)))
      var received = [Int32](repeating: -1, count: lanes.count)
      try demand(agh_receive_lanes(receiver, &received, Int32(lanes.count)))
      for fd in received { XCTAssertEqual(fcntl(fd, F_GETFD) & FD_CLOEXEC, FD_CLOEXEC) }
      let context = ConnectionContext(channels: Dictionary(uniqueKeysWithValues: zip(lanes, received)),
        host: getpid(), scheduler: server.scheduler)
      try server.accept(context)
      try context.watchBroker(receiver)
      transferred = true
      return (context, hosts[0], broker)
    }
    let (a, sender, brokerA) = try client()
    let (b, other, brokerB) = try client()
    defer { withExtendedLifetime(sender) {} }
    XCTAssertNotEqual(a.connectionId, b.connectionId)
    let fence = SessionFence(activity: { 0 })
    try b.protect(fence)
    try fence.open("lease", 0)
    try brokerA.close()
    let end = ContinuousClock.now + .seconds(1)
    while !a.expired && ContinuousClock.now < end { usleep(1_000) }
    XCTAssertTrue(a.expired)
    server.close(a.connectionId)
    try fence.heartbeat()
    try fence.check("lease")
    XCTAssertFalse(server.stopping)
    XCTAssertNil(try a.file(0).read(upToCount: 1))
    b.readWork { file in
      guard let data = try file.read(upToCount: 1) else { throw Refusal.unavailable }
      return data
    }
    try other.write(contentsOf: Data([42]))
    let (value, ticket) = try b.nextWork()
    XCTAssertEqual(value, Data([42]))
    server.scheduler.leave(try server.scheduler.enter(ticket, deadline: .now + .seconds(1)))
    b.closed(try fence.stop("lease", epoch: nil))
    server.close(b.connectionId)
    XCTAssertEqual(try brokerB.read(upToCount: 1), Data([1]))
    XCTAssertTrue(server.stopping)
    XCTAssertThrowsError(try fence.heartbeat())
    XCTAssertThrowsError(try server.accept(b))
  }
}

extension ChannelTests {
  func testSharedReadyBindsRuntimeProcessStartAndPrivateDirectory() throws {
    let root = FileManager.default.temporaryDirectory
    let endpoint = try SharedEndpoint(root: root.path, audit: 1, digest: ref())
    defer { try? FileManager.default.removeItem(atPath: endpoint.directory) }
    XCTAssertNil(try endpoint.inspect())
    XCTAssertFalse(FileManager.default.fileExists(atPath: endpoint.socketPath))
    XCTAssertNil(try endpoint.readReady())
    let ready = try endpoint.publish()
    XCTAssertEqual(try endpoint.readReady()?.binding, ready.binding)
    XCTAssertThrowsError(try endpoint.inspect(), "published instance without a socket")
    // A crash can leave both files behind. A live listener with a dead
    // publisher is ambiguous, even in a private runtime directory.
    let path = endpoint.readyPath
    let dead = SharedEndpoint.Ready(sharedVersion: 1, key: ready.key, pid: Int32.max,
      start: ready.start, instanceId: ready.instanceId)
    let bytes = try JSONEncoder().encode(dead)
    try bytes.write(to: URL(fileURLWithPath: path))
    XCTAssertEqual(chmod(path, 0o600), 0)
    XCTAssertNil(try endpoint.readReady())
    XCTAssertNil(try endpoint.inspect())
    let listener = try endpoint.socket(listening: true)
    XCTAssertThrowsError(try endpoint.inspect())
    XCTAssertEqual(close(listener), 0)
    XCTAssertNil(try endpoint.inspect())
    XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path)), bytes)
    XCTAssertTrue(FileManager.default.fileExists(atPath: endpoint.socketPath))
    let owner = try LoginLock(path: endpoint.directory + "/fixture.lock")
    let replacement = try endpoint.publish()
    endpoint.retire(ready, holding: owner)
    XCTAssertEqual(try endpoint.readReady(), replacement)
    XCTAssertTrue(FileManager.default.fileExists(atPath: endpoint.socketPath))
    endpoint.retire(replacement, holding: owner)
    XCTAssertFalse(FileManager.default.fileExists(atPath: endpoint.socketPath))
    XCTAssertFalse(FileManager.default.fileExists(atPath: path))
    let fake = SharedEndpoint.Ready(sharedVersion: 1, key: ready.key, pid: getpid(),
      start: "old", instanceId: ready.instanceId)
    try JSONEncoder().encode(fake).write(to: URL(fileURLWithPath: path))
    XCTAssertEqual(chmod(path, 0o600), 0)
    XCTAssertThrowsError(try endpoint.readReady())
    XCTAssertThrowsError(try endpoint.inspect())
    XCTAssertEqual(unlink(path), 0)
    XCTAssertEqual(symlink(endpoint.directory, path), 0)
    XCTAssertThrowsError(try endpoint.readReady())
    XCTAssertThrowsError(try endpoint.inspect())
    XCTAssertEqual(unlink(path), 0)
    _ = try endpoint.publish()
    XCTAssertEqual(chmod(path, 0o644), 0)
    XCTAssertThrowsError(try endpoint.readReady())
  }
}
