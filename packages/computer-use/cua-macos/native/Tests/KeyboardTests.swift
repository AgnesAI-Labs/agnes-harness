import AppKit
import Carbon
import XCTest

@testable import CUAFeatures

extension HeldKeyReceipt {
  static func left(shift: Bool) throws -> HeldKeyReceipt {
    let key = try HeldKey("ArrowLeft", shift ? ["shift"] : [], layout: KeyboardLayout.current())
    return HeldKeyReceipt(key)
  }
}

final class KeyboardTests: XCTestCase {
  private let owner = KeyGuardian.Owner(lease: "lease", action: "key", epoch: 3)

  private func withMarker(_ run: (ResumeMarker, URL) throws -> Void) throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    try demand(fd >= 0)
    defer {
      close(fd)
      try? FileManager.default.removeItem(at: url)
    }
    try run(ResumeMarker(fd: fd), url)
  }

  func testPrivateEventPairRequiresSameOwnerAndOrderedReleaseWithoutPosting() throws {
    let receipt = try HeldKeyReceipt.left(shift: true)
    let (down, up) = try receipt.events()
    let foreign = try HeldKeyReceipt.left(shift: true).events().up
    XCTAssertEqual(down.type, .keyDown)
    XCTAssertEqual(up.type, .keyUp)
    XCTAssertTrue(down.flags.contains(.maskShift))
    XCTAssertEqual(up.flags, down.flags)
    XCTAssertEqual(down.getIntegerValueField(.keyboardEventKeycode), Int64(kVK_LeftArrow))
    receipt.observe(.keyUp, up)
    receipt.observe(.keyDown, down)
    receipt.observe(.keyUp, up)
    XCTAssertFalse(receipt.received())

    let valid = try HeldKeyReceipt.left(shift: true)
    let (first, last) = try valid.events()
    valid.observe(.keyDown, first)
    valid.observe(.keyUp, foreign)
    XCTAssertTrue(valid.held)
    valid.observe(.keyUp, last)
    XCTAssertTrue(valid.received())
    XCTAssertFalse(valid.received())

    let modifier = try HeldKey("shift", ["alt"], layout: KeyboardLayout.current())
    for wrong in [false, true] {
      let receipt = HeldKeyReceipt(modifier)
      let (down, up) = try receipt.events()
      XCTAssertEqual(down.type, .flagsChanged)
      XCTAssertEqual(up.type, .flagsChanged)
      XCTAssertEqual(down.flags, [.maskAlternate, .maskShift])
      XCTAssertEqual(up.flags, .maskAlternate)
      receipt.observe(.flagsChanged, down)
      if wrong { up.flags = [] }
      receipt.observe(.flagsChanged, up)
      XCTAssertEqual(receipt.received(), !wrong)
    }
  }

  func testReceiptFailureCannotBeRepairedByLateMatchingEvents() throws {
    for fault in ["timeout", "duplicateDown", "duplicateUp", "repeat", "disabled", "flags", "pid"] {
      let receipt = try HeldKeyReceipt.left(shift: false)
      let (down, up) = try receipt.events()
      receipt.observe(.keyDown, down)
      switch fault {
      case "timeout":
        XCTAssertFalse(receipt.received())
      case "duplicateDown":
        receipt.observe(.keyDown, down)
      case "duplicateUp":
        receipt.observe(.keyUp, up)
      case "repeat":
        up.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
        receipt.observe(.keyUp, up)
        up.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
      case "disabled":
        receipt.observe(.tapDisabledByTimeout, up)
      case "flags":
        up.flags = [.maskCommand, .maskNumericPad]
        receipt.observe(.keyUp, up)
        up.flags = [.maskNumericPad]
      default:
        up.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(getppid()))
      }
      receipt.observe(.keyUp, up)
      XCTAssertFalse(receipt.received(), fault)
    }
  }

  func testEndedChannelBeforePostDoesNotRequireAKeyUp() throws {
    try withMarker { marker, _ in
      var sockets: [Int32] = [-1, -1]
      try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
      let link = try WatchLink(sockets[0])
      let peer = try WatchLink(sockets[1])
      let ended = DispatchSemaphore(value: 0)
      let guardian = KeyGuardian()
      let result = guardian.gesture(owner, hold: 1, marker: marker, alive: { true },
        down: {
          XCTAssertEqual(ended.wait(timeout: .now() + 1), .success)
          try link.beginPost()
          XCTFail("A closed channel cannot authorize event posting")
        }, endHold: {
          link.end()
          ended.signal()
        }, release: {
          XCTFail("No key reached the OS")
          return false
        })
      XCTAssertEqual(peer.read(50), Data())
      XCTAssertEqual(result, .refused)
      XCTAssertFalse(guardian.blocked)
      XCTAssertEqual(try marker.snapshot(), Data())
      XCTAssertNoThrow(try SessionFence().protectKeys(marker))
    }
  }

  func testBlockedPostOrAckIsolatesEvenAfterLateConfirmation() throws {
    for phase in ["post", "ack", "stalled", "cancel", "revoke", "disconnect"] {
      try withMarker { marker, _ in
        let fence = SessionFence(activity: { 0 })
        try fence.protectKeys(marker)
        try fence.open("lease", 3)
        let id = owner
        let resume = DispatchSemaphore(value: 0)
        let released = DispatchSemaphore(value: 0)
        let ended = DispatchSemaphore(value: 0)
        let start = DispatchTime.now()
        let result = try fence.dispatch("lease", epoch: 3, action: "key", activity: 0) {
          fence.keys.gesture(
            id, hold: ["post", "ack"].contains(phase) ? 10 : 1000, marker: marker,
            alive: { fence.holding(id, activity: 0) },
            down: {
              switch phase {
              case "cancel": _ = try? fence.stop("lease", epoch: 4)
              case "revoke": _ = try? fence.stop("lease", epoch: nil)
              case "disconnect": fence.invalidate()
              default: break
              }
              if phase != "ack" { _ = resume.wait(timeout: .now() + 2) }
            }, endHold: { ended.signal() },
            release: {
              if phase == "ack" { _ = resume.wait(timeout: .now() + 2) }
              released.signal()
              return true
            })
        }
        XCTAssertLessThan(DispatchTime.now(), start + .milliseconds(850), phase)
        XCTAssertEqual(result, .isolated)
        XCTAssertEqual(ended.wait(timeout: .now()), .success)
        XCTAssertEqual(released.wait(timeout: .now()), .timedOut)
        XCTAssertThrowsError(try fence.requireControl())
        XCTAssertThrowsError(try SessionFence().protectKeys(marker))
        resume.signal()
        XCTAssertEqual(released.wait(timeout: .now() + 1), .success)
        XCTAssertEqual(released.wait(timeout: .now() + .milliseconds(10)), .timedOut)
        XCTAssertThrowsError(try marker.clear())
        XCTAssertThrowsError(try SessionFence().protectKeys(marker))
        XCTAssertThrowsError(
          try fence.dispatch("lease", epoch: 3, action: "next", activity: 0) {
            XCTFail()
          })
      }
    }
  }

  func testHostDeathWakesReleaseBeforeHoldExpires() throws {
    try withMarker { marker, _ in
      let host = Process()
      let input = Pipe()
      let control = Pipe()
      host.executableURL = URL(fileURLWithPath: "/bin/sh")
      host.arguments = ["-c", "read trigger && kill -KILL $$"]
      host.standardInput = input
      host.standardOutput = control
      try host.run()
      let fence = SessionFence(activity: { 0 })
      let drained = DispatchSemaphore(value: 0)
      DispatchQueue.global().async {
        _ = control.fileHandleForReading.readDataToEndOfFile()
        fence.invalidate()
        fence.keys.drain()
        drained.signal()
      }
      var trace = [String]()
      let id = owner
      try fence.open("lease", 3)
      try fence.dispatch("lease", epoch: 3, action: "key", activity: 0) {
        let result = fence.keys.gesture(
          id, hold: 1000, marker: marker,
          alive: {
            fence.holding(id, activity: 0)
          },
          down: {
            trace.append("down")
            input.fileHandleForWriting.write(Data([49, 10]))
          },
          release: {
            trace.append("up")
            return true
          })
        XCTAssertEqual(result, .interrupted)
      }
      host.waitUntilExit()
      XCTAssertEqual(host.terminationStatus, SIGKILL)
      XCTAssertEqual(drained.wait(timeout: .now() + 2), .success)
      XCTAssertEqual(trace, ["down", "up"])
      XCTAssertTrue(try marker.snapshot().isEmpty)
      XCTAssertThrowsError(try fence.open("fresh", 4))
    }
  }

  func testProtectedLabelsBlockKeyboardOperations() throws {
    for label in ["API Key", "verification code", "验证码", "Token", "密钥", "pass-code", "驗證碼"] {
      XCTAssertTrue(KeyboardPlan.sensitive(label))
    }
    XCTAssertFalse(KeyboardPlan.sensitive("Body"))
    for id in ["body", "Note[id=\(UUID().uuidString)]", "document-42"] {
      XCTAssertTrue(try KeyboardPlan.safeIdentifier(.success, id as CFString, role: kAXTextAreaRole))
      XCTAssertFalse(try KeyboardPlan.safeIdentifier(.success, (id + "password") as CFString, role: kAXTextAreaRole))
    }
    XCTAssertThrowsError(try axValue((AXError.failure, nil as CFTypeRef?)))
    XCTAssertTrue(try KeyboardPlan.safeIdentifier(.failure, nil, role: kAXTextAreaRole))
    XCTAssertFalse(try KeyboardPlan.safeIdentifier(.success, "apiKey" as CFString, role: kAXTextAreaRole))
    XCTAssertThrowsError(try KeyboardPlan.safeIdentifier(.failure, nil, role: kAXTextFieldRole))
    XCTAssertThrowsError(try KeyboardPlan.safeIdentifier(.cannotComplete, nil, role: kAXTextAreaRole))
    XCTAssertThrowsError(try KeyboardPlan.safeIdentifier(.success, nil, role: kAXTextAreaRole))
  }

  func testSelectionIsOneGraphemeAndNeverWraps() throws {
    for unit in ["e\u{301}", "👩🏽‍💻", "中", "🇨🇳"] {
      let value = "a" + unit
      for right in [true, false] {
        let caret = right ? 1 : value.utf16.count
        let move = Shortcut.move(right: right, shift: false)
        let select = Shortcut.move(right: right, shift: true)
        let end = right ? value.utf16.count : 1
        XCTAssertEqual(try move.selection(value, caret: caret), NSRange(location: end, length: 0))
        XCTAssertEqual(
          try select.selection(value, caret: caret), NSRange(location: 1, length: unit.utf16.count))
        XCTAssertThrowsError(try move.selection(value, caret: right ? value.utf16.count : 0))
        if unit.utf16.count > 1 { XCTAssertThrowsError(try move.selection(value, caret: 2)) }
      }
    }
    XCTAssertThrowsError(
      try TextWrite.inserting("x", into: String(repeating: "a", count: 65536), at: 0))
  }

  func testCommandUsesActualLayoutDataWithoutSwitchingInputSource() throws {
    let props = [kTISPropertyInputSourceID as String: "com.apple.keylayout.US"] as CFDictionary
    let sources = TISCreateInputSourceList(props, true).takeRetainedValue() as NSArray
    let source = try XCTUnwrap(sources.firstObject) as! TISInputSource
    let raw = try XCTUnwrap(TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData))
    let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    let layout = KeyboardLayout(id: "fixture", data: data, keyboard: 40)
    XCTAssertEqual(try layout.commandCode("n"), UInt16(kVK_ANSI_N))
    XCTAssertEqual(try layout.commandCode("a"), UInt16(kVK_ANSI_A))
    XCTAssertThrowsError(try layout.commandCode("文"))
  }

  func testSignedApplicationCommandWithWindowFocusAndNoEditor() throws {
    let chord: Object = ["appHandle": "editor", "key": "n", "modifiers": ["command"]]
    XCTAssertNoThrow(try signedCall("pressKey", chord.merging(["useSystemInput": true]) { $1 }))
    for extra: Object in [["elementId": "button"], ["useSystemInput": "yes"], ["key": "v"]] {
      XCTAssertThrowsError(try signedCall("pressKey", chord.merging(extra) { $1 }))
    }
    let call = try signedCall("pressKey", chord)
    let fence = SessionFence(activity: { 0 })
    try fence.open("lab", call.epoch)
    var documents = [1]
    func inventory() throws -> DocumentWindows<Int> {
      try DocumentWindows(.init(appChildren: documents, windows: documents, focused: documents.last),
        ownedRole: { _ in kAXWindowRole }, document: { $0 == 1 ? "original" : "new" })
    }
    let before = try inventory()
    let roles = [2: kAXMenuBarRole, 3: kAXMenuBarItemRole, 4: kAXMenuRole, 5: kAXMenuItemRole]
    let edges = [2: [3], 3: [4], 4: [5]]
    var enabled = true
    let reader = AXTreeReader<Int>(root: 1, verify: { _ in .success }, attribute: { node, name in
      switch name {
      case kAXRoleAttribute: return (.success, roles[node])
      case kAXChildrenAttribute: return (.success, edges[node] ?? [])
      case kAXParentAttribute: return (.success, node - 1)
      case kAXMenuItemCmdCharAttribute: return (.success, "N")
      case kAXMenuItemCmdModifiersAttribute: return (.success, 0)
      case kAXEnabledAttribute: return (.success, enabled)
      default: return (.attributeUnsupported, nil)
      }
    }, count: { (.success, edges[$0]?.count ?? 0) },
      range: { (.success, Array((edges[$0] ?? [])[$1])) })
    func resolve(_ focused: Int?) throws -> Int {
      let target = try call.keyboardTarget(focused: focused, windows: ["front": 1, "other": 9])
      try demand(target == "front" && Shortcut(params: call.params) == .newDocument)
      let nodes = [reader.root]
      let anchor = try NewDocument.menuAnchor(nodes, focus: focused, complete: true) { _ in false }
      let scope = AXReadScope(roots: nodes, listed: true, menu: 2, receiver: nodes[anchor])
      return try scope.commandItem(call.params.string("key"), in: reader, depth: 8, limit: 12,
        budget: AXReadBudget(), pressable: {
          $0 == 5 && NewDocument.matches(role: kAXMenuItemRole, label: "New Document")
        })
    }
    let approved = try resolve(1)
    var presses = [Int]()
    func send() throws {
      try fence.dispatch("lab", epoch: call.epoch, action: call.operation, activity: 0) {
        let item = try resolve(1)
        try demand(approved == item)
        presses.append(item)
        documents.append(2)
      }
    }
    XCTAssertThrowsError(try resolve(nil))
    enabled = false
    XCTAssertThrowsError(try resolve(1))
    enabled = true
    try send()
    XCTAssertThrowsError(try send())
    XCTAssertEqual(presses, [5])
    XCTAssertTrue(try before.confirms(inventory(), insertedRow: false))

    let edit = try signedCall("typeText", ["appHandle": "editor", "windowId": "front", "text": "hello"])
    XCTAssertTrue(edit.targetsPartialElement("field", focused: true, axInsertion: true))
    XCTAssertFalse(edit.targetsPartialElement("field", focused: true, axInsertion: false))
    let point: Object = ["appHandle": "editor", "windowId": "front", "relative": true, "x": 25, "y": 40]
    XCTAssertThrowsError(try signedCall("click", point.merging(["x": 1000]) { $1 }))
    let click = try signedCall("click", point)
    var edits = [String](), hits = [CGPoint]()
    XCTAssertThrowsError(try fence.dispatch("lab", epoch: edit.epoch, action: edit.operation, activity: 0) {
      try demand(edit.targetsPartialElement("field", focused: false, axInsertion: true))
      edits.append(try edit.params.string("text"))
    }) { XCTAssertEqual($0 as? Refusal, .forbidden) }
    XCTAssertThrowsError(try fence.dispatch("lab", epoch: click.epoch, action: click.operation, activity: 0) {
      let request = try PointerRequest(method: click.method, params: click.params)
      guard case .point(let x, let y) = request.start else { return XCTFail() }
      let frame = FrameGeometry(bounds: .zero, width: 100, height: 100)
      hits.append(try frame.pointer(x, y, pixel: request.pixel, revealed: []))
    }) { XCTAssertEqual($0 as? Refusal, .stale) }
    XCTAssertTrue(edits.isEmpty)
    XCTAssertTrue(hits.isEmpty)
  }

  func testSignedApplicationHoldDrainsOnlyTheOriginalReceiverOrIsolates() throws {
    for confirmed in [true, false] {
      try withMarker { marker, _ in
        let scheduler = RequestScheduler()
        let connection = ConnectionContext(channels: [:], host: 99, scheduler: scheduler)
        defer { connection.cancel() }
        let fence = ConnectionContext.$current.withValue(connection) { SessionFence(activity: { 0 }) }
        try connection.protect(fence)
        try fence.protectKeys(marker)
        let call = try signedCall("sendKeyEvent", ["appHandle": "editor", "key": "shift", "direction": "down"])
        try fence.open("lab", call.epoch)
        let owner = KeyGuardian.Owner(lease: "lab", action: call.operation, epoch: call.epoch)
        let windows = ["front": 1, "other": 2]
        var focus = 1
        var events = [String]()
        let target = try call.keyboardTarget(focused: focus, windows: windows)
        let key = methodKey(try call.params.string("key"))
        let ticket = try scheduler.enter(connection.connectionId, deadline: .now + .seconds(1))
        defer { scheduler.leave(ticket) }
        try fence.dispatch("lab", epoch: call.epoch, action: call.operation, activity: 0) {
          let route = HeldInputs.Route(down: { events.append("\(target) down"); return true },
            alive: { true }, heartbeat: {}, release: { events.append("\(target) up"); return confirmed })
          try requireDelivery(fence.hold(owner, activity: 0, target: target,
            application: call.params["windowId"] == nil, input: .key(key), route: route))
        }
        focus = 2
        XCTAssertThrowsError(try call.keyboardTarget(focused: nil, windows: windows))
        XCTAssertEqual(fence.releaseHeld(lease: "lab", epoch: call.epoch,
          target: try call.keyboardTarget(focused: focus, windows: windows), input: .key(key)), .refused)
        let stop = try fence.stop("lab", epoch: call.epoch + 1)
        XCTAssertEqual(stop["cleanup"] as? String, confirmed ? "clear" : "unknown")
        XCTAssertEqual(fence.held.releaseAll(), confirmed)
        XCTAssertEqual(events, ["front down", "front up"])
        XCTAssertEqual(scheduler.unsafe, !confirmed)
        if confirmed { XCTAssertTrue(try marker.snapshot().isEmpty) }
        else { XCTAssertThrowsError(try marker.snapshot()) }
      }
    }
  }

  func testCancellationExpiryAndTakeoverOnlyReleaseTheOwner() throws {
    for reason in ["cancel", "timeout", "takeover", "disconnect", "none"] {
      try withMarker { marker, _ in
        try marker.arm()
        let original = try marker.snapshot()
        var count = 0
        var now = ContinuousClock.now
        let fence = SessionFence(activity: { count }, now: { now })
        try fence.open("lease", 3)
        var trace = [String]()
        let id = owner
        try fence.dispatch("lease", epoch: 3, action: "key", activity: 0) {
          let result = fence.keys.tap(
            id, marker: marker,
            alive: {
              fence.holding(id, activity: 0)
            },
            down: {
              trace.append("down")
              switch reason {
              case "timeout": now += .seconds(16)
              case "takeover": count += 1
              case "cancel": _ = try? fence.stop("lease", epoch: 4)
              case "disconnect": fence.invalidate()
              default: fence.keys.cancel("foreign")
              }
            },
            release: {
              trace.append("up")
              return true
            })
          XCTAssertEqual(result, reason == "none" ? .completed : .interrupted)
          XCTAssertEqual(trace, ["down", "up"])
        }
        XCTAssertEqual(try marker.snapshot(), original)
        XCTAssertThrowsError(
          try fence.dispatch("lease", epoch: 3, action: "key", activity: 0) { XCTFail() })
        if reason != "none" {
          XCTAssertThrowsError(
            try fence.dispatch("lease", epoch: 3, action: "late", activity: count) { XCTFail() })
        }
      }
    }
  }

  func testUnknownReleaseSurvivesReconnectAndCannotBeClearedByApproval() throws {
    try withMarker { marker, _ in
      let fence = SessionFence(activity: { 0 })
      try fence.protectKeys(marker)
      let keys = fence.keys
      XCTAssertEqual(
        keys.tap(owner, marker: marker, alive: { true },
          ready: { keys.cancel("key"); return true },
          down: { XCTFail() }, release: { XCTFail(); return false }), .refused)
      XCTAssertEqual(try marker.snapshot(), Data())
      XCTAssertEqual(
        keys.tap(
          owner, marker: marker, alive: { false },
          down: { XCTFail() },
          release: {
            XCTFail()
            return true
          }), .refused)
      XCTAssertEqual(
        keys.tap(
          owner, marker: marker, alive: { true },
          down: {}, release: { false }), .isolated)
      XCTAssertThrowsError(try fence.requireControl())
      XCTAssertThrowsError(try marker.clear())
      XCTAssertThrowsError(try SessionFence().protectKeys(marker))
      XCTAssertEqual(
        keys.tap(
          owner, marker: marker, alive: { true },
          down: { XCTFail() },
          release: {
            XCTFail()
            return true
          }), .refused)
    }
  }

  func testKilledExecutorLeavesAnUnclearableMarker() throws {
    if let path = ProcessInfo.processInfo.environment["AGH_KEY_TEST_MARKER"] {
      let fd = open(path, O_RDWR | O_NOFOLLOW)
      guard fd >= 0 else { _exit(2) }
      _ = KeyGuardian().tap(
        owner, marker: ResumeMarker(fd: fd), alive: { true },
        down: { kill(getpid(), SIGKILL) }, release: { false })
      _exit(3)
    }
    try withMarker { marker, url in
      let child = Process()
      child.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
      child.arguments = [
        "xctest", "-XCTest",
        "DesktopRuntimeTests.KeyboardTests/testKilledExecutorLeavesAnUnclearableMarker",
        Bundle(for: KeyboardTests.self).bundlePath,
      ]
      child.environment = ["AGH_KEY_TEST_MARKER": url.path]
      child.standardOutput = FileHandle.nullDevice
      try child.run()
      child.waitUntilExit()
      XCTAssertEqual(child.terminationReason, .uncaughtSignal)
      XCTAssertEqual(child.terminationStatus, SIGKILL)
      XCTAssertThrowsError(try SessionFence().protectKeys(marker))
      XCTAssertThrowsError(try marker.clear())
    }
  }
}
