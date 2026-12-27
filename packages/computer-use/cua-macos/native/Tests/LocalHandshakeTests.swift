#if DEBUG || AGH_RELEASE
  import XCTest
  @testable import CUAFeatures

  final class LocalHandshakeTests: XCTestCase {
    private func pair(_ run: (Int32, Int32) throws -> Void) throws {
      var sockets: [Int32] = [-1, -1]
      try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
      defer { close(sockets[0]); close(sockets[1]) }
      try run(sockets[0], sockets[1])
    }

    func testSharedInspectionNeverAdmitsDesktopLanes() throws {
      for isolated in [false, true, nil] as [Bool?] {
        try pair { client, worker in
          let status = ["accessibility": true, "screen": false, "inputMonitoring": false, "locked": false]
          let peer = try LocalHandshake(worker, runtime: "bound", command: "--desktop-session")
          let request = try LocalHandshake(client, runtime: "bound", command: "--desktop-session")
          let done = expectation(description: "status and admission are distinct")
          DispatchQueue.global().async {
            defer { done.fulfill() }
            do {
              let admit = try peer.respondToShared(inspect: { status }, isolated: { isolated ?? false })
              XCTAssertEqual(admit, isolated == nil)
            } catch { XCTFail("shared probe failed: \(error)") }
          }
          let result = try request.query(inspectOnly: isolated != nil)
          XCTAssertEqual(result["inputIsolated"], isolated)
          XCTAssertEqual(result.filter { $0.key != "inputIsolated" }, status)
          wait(for: [done], timeout: 2)
        }
      }
    }

    func testInspectionDuringHeldInputLeavesOwnershipAndQueueIntact() throws {
      let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
      defer { unlink(path) }
      XCTAssertTrue(try PermissionGuideController.inputAvailable(nil, path: path))
      XCTAssertFalse(FileManager.default.fileExists(atPath: path))
      let owner = try LoginLock.input(path: path)
      let server = SharedHelperServer()
      let queue = server.scheduler
      let ticket = try queue.enter("first", deadline: .now + .seconds(5))
      let waiting = try queue.enqueue("second")
      XCTAssertTrue(queue.pin("first"))
      let press = try owner.marker.beginPress()
      let status = ["accessibility": true, "screen": true, "inputMonitoring": true, "locked": false]
      func inspect() throws -> Bool {
        var result = false
        try pair { client, worker in
          let peer = try LocalHandshake(worker, runtime: "bound", command: "--desktop-session")
          let request = try LocalHandshake(client, runtime: "bound", command: "--desktop-session")
          let done = expectation(description: "read-only inspection")
          DispatchQueue.global().async {
            defer { done.fulfill() }
            do {
              let admitted = try peer.respondToShared(inspect: { status },
                isolated: { try server.inputIsolated(owner) })
              XCTAssertFalse(admitted)
            } catch { XCTFail("inspection failed: \(error)") }
          }
          result = try PermissionGuideController.inputAvailable(request.query(inspectOnly: true), path: path)
          wait(for: [done], timeout: 2)
        }
        return result
      }
      for _ in 0..<3 { XCTAssertTrue(try inspect()) }
      XCTAssertThrowsError(try PermissionGuideController.inputAvailable(["locked": true, "inputIsolated": false], path: path))
      XCTAssertThrowsError(try PermissionGuideController.inputAvailable(status, path: path))
      XCTAssertThrowsError(try LoginLock.input(path: path))
      XCTAssertEqual(queue.waiting, 1)
      try owner.marker.endPress(press)
      queue.unpin("first", confirmed: true)
      queue.leave(ticket)
      queue.leave(try queue.enter(waiting, deadline: .now + .seconds(1)), isolated: true)
      XCTAssertFalse(try inspect())
      XCTAssertTrue(owner.current)
    }

    func testIsolationDuringSharedHandshakeRefusesDesktopLanes() throws {
      try pair { client, worker in
        let peer = try LocalHandshake(worker, runtime: "bound", command: "--desktop-session")
        let request = try LocalHandshake(client, runtime: "bound", command: "--desktop-session")
        let done = expectation(description: "isolated peer refused admission")
        DispatchQueue.global().async {
          defer { shutdown(worker, SHUT_RDWR); done.fulfill() }
          var isolated = false
          do {
            _ = try peer.respondToShared(inspect: {
              isolated = true
              return ["accessibility": true, "screen": false, "inputMonitoring": false, "locked": false]
            }, isolated: { isolated })
            XCTFail("isolation must stop the admission handshake")
          } catch { XCTAssertEqual(error as? Refusal, .unavailable) }
        }
        XCTAssertThrowsError(try request.query())
        wait(for: [done], timeout: 2)
      }
    }

    func testRejectOtherUserRootAndChangedEffectiveUID() throws {
      try LocalHandshake.checkUser(501, current: 501, effective: 501)
      XCTAssertThrowsError(try LocalHandshake.checkUser(502, current: 501, effective: 501))
      XCTAssertThrowsError(try LocalHandshake.checkUser(501, current: 501, effective: 502))
      XCTAssertThrowsError(try LocalHandshake.checkUser(0, current: 0, effective: 0))
    }

    func testTimedOutAndDisconnectedPeersNeverQueryPermissions() throws {
      try pair { client, worker in
        let check = try LocalHandshake(worker, runtime: "build", command: "status", timeout: .milliseconds(30))
        XCTAssertThrowsError(try check.respond { XCTFail("unexpected access"); return [:] }) {
          XCTAssertEqual($0 as? LocalHandshake.Failure, .timeout)
        }
        shutdown(client, SHUT_RDWR)
        let retry = try LocalHandshake(worker, runtime: "build", command: "status")
        XCTAssertThrowsError(try retry.respond { XCTFail("unexpected access"); return [:] })
      }
    }

    func testRejectOldReadyWrongProtocolBuildAndMode() throws {
      let id = UUID()
      for (version, runtime, connection, command) in [
        (1, "current", UUID(), "status"), (2, "current", id, "status"),
        (1, "previous", id, "status"), (1, "current", id, "work"),
      ] {
        try pair { client, worker in
          let message = LocalHandshake.Message(kind: "ready", version: version,
            runtime: runtime, connection: connection, command: command)
          let body = try JSONEncoder().encode(message)
          let frame = withUnsafeBytes(of: UInt16(body.count).bigEndian) { Data($0) } + body
          try FileHandle(fileDescriptor: worker).write(contentsOf: frame)
          let check = try LocalHandshake(client, runtime: "current", command: "status")
          XCTAssertThrowsError(try check.expect("ready", id)) { error in
            if version != 1 || runtime != "current" {
              XCTAssertEqual(error as? LocalHandshake.Failure, .version)
            }
          }
        }
      }
    }

    func testRejectStaleQueryAfterSuccessfulHelloBeforeReadingPermissions() throws {
      try pair { client, worker in
        let file = FileHandle(fileDescriptor: client)
        for kind in ["hello", "query"] {
          let frame = LocalHandshake.Message(kind: kind, version: 1, runtime: "current",
            connection: UUID(), command: "status")
          let body = try JSONEncoder().encode(frame)
          try file.write(contentsOf: withUnsafeBytes(of: UInt16(body.count).bigEndian) { Data($0) } + body)
        }
        let app = try LocalHandshake(worker, runtime: "current", command: "status")
        XCTAssertThrowsError(try app.respond { XCTFail("stale request read permissions"); return [:] })
        let host = try LocalHandshake(client, runtime: "current", command: "status")
        _ = try host.expect("ready", nil)
      }
    }
  }
#endif
