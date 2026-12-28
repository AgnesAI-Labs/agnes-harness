import AppKit
import Carbon
import XCTest

@testable import CUAFeatures

final class KeyWatchTests: XCTestCase {
  private let code = CGKeyCode(kVK_LeftArrow)

  // XCTest is the executable in EditLab. Use its own process for the
  // signed peer check, with the real tap only in the opt-in live fixture.
  static func peer() -> Process {
    let process = Process()
    process.executableURL = Bundle.main.executableURL
    process.arguments = [
      "-XCTest", "DesktopRuntimeTests.KeyWatchTests/testExecutorDeath",
      Bundle(for: KeyWatchTests.self).bundlePath,
    ]
    process.environment = ["AGH_TEST_WATCH": "lab"]
    return process
  }

  func testExecutorDeath() throws {
    let env = ProcessInfo.processInfo.environment
    if env["AGH_TEST_WATCH"] == "lab" {
      try KeyWatch.run()
      return
    }
    if let mode = env["AGH_TEST_ACK"] {
      let (link, config) = try KeyWatch.receive()
      let receipt = try HeldKeyReceipt(config.heldKey(), sender: config.parent, tag: config.tag)
      let (down, up) = try receipt.events()
      down.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(config.parent))
      try demand(link.send(Data([1])))
      // Simulate tap delivery only after the first pulse.
      try demand(link.read(1000) == Data([1]))
      receipt.observe(.keyDown, down)
      // Leave subsequent heartbeats and EOF on the real channel.
      // Exercise the release acknowledgement only, without a held-down reply.
      let ok = KeyWatch.monitor(
        link, hold: 1000, receipt: receipt, canRelease: { config.current }
      ) {
        if mode == "wrong" {
          up.setIntegerValueField(.keyboardEventKeycode, value: Int64(kVK_RightArrow))
        }
        receipt.observe(.keyUp, up)
      }
      // Delay only the exact reply, after the real channel has been
      // half-closed. No key events are posted by this peer.
      if ok {
        if mode == "delayed" { Thread.sleep(forTimeInterval: 0.040) }
        if mode == "late" { Thread.sleep(forTimeInterval: 0.400) }
        try demand(link.send(Data([2])))
      }
      return
    }
    if let path = env["AGH_TEST_FIXTURE"] {
      let dir = URL(fileURLWithPath: path)
      if env["AGH_TEST_WATCH"] == "watch" {
        try watch(dir)
      } else {
        try execute(dir)
      }
      return
    }

    try assertExecutorDeath(pointer: false)
  }

  func testDragExecutorDeath() throws {
    try assertExecutorDeath(pointer: true)
  }

  private func assertExecutorDeath(pointer: Bool) throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: dir) }
    let sender = Self.peer()
    sender.environment = ["AGH_TEST_FIXTURE": dir.path, "AGH_TEST_WATCH": "sender"]
    if pointer { sender.environment?["AGH_TEST_DRAG"] = "1" }
    try sender.run()
    sender.waitUntilExit()
    XCTAssertEqual(sender.terminationReason, .uncaughtSignal)
    XCTAssertEqual(sender.terminationStatus, SIGKILL)
    let trace = try waitFor(dir.appendingPathComponent("result"))
    XCTAssertEqual(String(decoding: trace, as: UTF8.self), "up-confirmed")
    let fd = open(dir.appendingPathComponent("marker").path, O_RDWR | O_NOFOLLOW)
    try demand(fd >= 0)
    defer { close(fd) }
    XCTAssertThrowsError(try SessionFence().protectKeys(ResumeMarker(fd: fd)))
  }

  private func waitFor(_ url: URL) throws -> Data {
    let deadline = DispatchTime.now() + .seconds(2)
    while DispatchTime.now() < deadline {
      if let data = try? Data(contentsOf: url) { return data }
      usleep(1000)
    }
    throw Refusal.unconfirmed
  }

  // A real executor and a separate watcher use the production channel.
  // Only the CGEvent endpoints are fixtures: exchange synthetic event metadata
  // through a private temporary directory instead of posting to a PID.
  private func execute(_ dir: URL) throws {
    let child = Self.peer()
    child.environment = ["AGH_TEST_FIXTURE": dir.path, "AGH_TEST_WATCH": "watch"]
    let pointer = ProcessInfo.processInfo.environment["AGH_TEST_DRAG"] == "1"
      ? PointerPair(button: .left, flags: 0, clicks: 1, start: .zero, end: CGPoint(x: 10, y: 15),
          drag: .init(duration: 1000, steps: 20)) : nil
    let target = getppid()
    let config = KeyWatch.Binding(
      parent: getpid(), target: target,
      launched: try XCTUnwrap(ProcessRef.started(target)), tag: .random(in: 1...Int64.max),
      code: pointer == nil ? code : 0, hold: pointer == nil ? KeyWatch.heldLimit : 1000,
      pointer: pointer, key: pointer == nil ? "ArrowLeft" : nil, modifiers: pointer == nil ? ["shift"] : nil)
    let guardProcess = try KeyWatch(config, child: child)
    let down = try pointer?.event(.leftMouseDown, at:.zero, tag:config.tag)
      ?? config.heldKey().events(tag: config.tag).down
    // CGEvent(data:) assigns the decoding process as the source. Carry
    // the synthetic source fields explicitly, just for this test.
    let payload = try JSONEncoder().encode([
      down.getIntegerValueField(.eventSourceUnixProcessID),
      down.getIntegerValueField(.eventSourceUserData),
    ])
    let fd = open(dir.appendingPathComponent("marker").path, O_RDWR | O_CREAT | O_EXCL, 0o600)
    try demand(fd >= 0)
    defer { close(fd) }
    _ = KeyGuardian().gesture(
      .init(lease: "lease", action: "one", epoch: 1),
      hold: 1000, marker: ResumeMarker(fd: fd), alive: { true },
      down: {
        guardProcess.heartbeat()
        do {
          try payload.write(to: dir.appendingPathComponent("down"), options: .atomic)
          _ = try self.waitFor(dir.appendingPathComponent("observed"))
          kill(getpid(), SIGKILL)
        } catch { XCTFail("no down receipt") }
      }, heartbeat: guardProcess.heartbeat, endHold: guardProcess.end,
      release: guardProcess.confirmed)
    XCTFail("executor unexpectedly returned")
  }

  private func watch(_ dir: URL) throws {
    let (link, config) = try KeyWatch.receive()
    let receipt: PressReceipt
    let down, up: CGEvent
    if let pair = config.pointer, let end = pair.end {
      receipt = PointerReceipt(pair,sender:config.parent,tag:config.tag)
      down = try pair.event(.leftMouseDown,at:pair.start,tag:config.tag)
      up = try pair.event(.leftMouseUp,at:end,tag:config.tag)
    } else {
      let keyboard = try HeldKeyReceipt(config.heldKey(), sender: config.parent, tag: config.tag)
      (down, up) = try keyboard.events()
      receipt = keyboard
    }
    try demand(link.send(Data([1])))
    let data = try waitFor(dir.appendingPathComponent("down"))
    let source = try JSONDecoder().decode([Int64].self, from: data)
    down.setIntegerValueField(.eventSourceUnixProcessID, value: source[0])
    down.setIntegerValueField(.eventSourceUserData, value: source[1])
    if let pointer = receipt as? PointerReceipt, let end = pointer.pair.end {
      pointer.observe(.leftMouseDown,down)
      let drag = try pointer.pair.event(.leftMouseDragged,at:end,tag:config.tag)
      drag.setIntegerValueField(.eventSourceUnixProcessID,value:source[0])
      pointer.observe(.leftMouseDragged,drag)
      try demand(pointer.position == end)
    } else {
      (receipt as? HeldKeyReceipt)?.observe(.keyDown,down)
    }
    try demand(receipt.held)
    try Data([1]).write(to: dir.appendingPathComponent("observed"), options: .atomic)
    let start = DispatchTime.now()
    var count = 0
    let ok = KeyWatch.monitor(
      link, hold: config.hold, receipt: receipt, canRelease: { config.current }
    ) {
      count += 1
      if let pointer = receipt as? PointerReceipt {
        pointer.observe(.leftMouseUp,up)
      } else {
        (receipt as? HeldKeyReceipt)?.observe(.keyUp,up)
      }
    }
    let trace =
      ok && count == 1 && DispatchTime.now() < start + .milliseconds(850)
      ? "up-confirmed" : "failed"
    try Data(trace.utf8).write(to: dir.appendingPathComponent("result"), options: .atomic)
  }

  func testSignedWatcherAckControlsReconnect() throws {
    for mode in ["exact", "delayed", "late", "wrong"] {
      let child = Self.peer()
      child.environment = ["AGH_TEST_ACK": mode]
      let target = getppid()
      let config = KeyWatch.Binding(
        parent: getpid(), target: target,
        launched: try XCTUnwrap(ProcessRef.started(target)), tag: .random(in: 1...Int64.max),
        code: code, hold: KeyWatch.heldLimit, key: "ArrowLeft", modifiers: [])
      let watcher = try KeyWatch(config, child: child)
      let url = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
      let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL, 0o600)
      try demand(fd >= 0)
      defer {
        close(fd)
        try? FileManager.default.removeItem(at: url)
      }
      let marker = ResumeMarker(fd: fd)
      let fence = SessionFence(activity: { 0 })
      try fence.protectKeys(marker)
      let result = fence.keys.gesture(
        .init(lease: "lease", action: "one", epoch: 1),
        hold: 50, marker: marker, alive: { true }, down: watcher.heartbeat,
        heartbeat: watcher.heartbeat, endHold: watcher.end, release: watcher.confirmed)
      child.waitUntilExit()
      XCTAssertEqual(child.terminationStatus, 0)
      if mode == "exact" || mode == "delayed" {
        XCTAssertEqual(result, .completed, mode)
        try SessionFence().protectKeys(marker)
      } else {
        XCTAssertEqual(result, .isolated)
        XCTAssertThrowsError(try fence.requireControl())
        XCTAssertThrowsError(try SessionFence().protectKeys(marker))
      }
    }
  }

  func testHeldBindingsRequireAnExactSafeRoute() throws {
    let layout = KeyboardLayout(id: "fixture", data: Data(), keyboard: 0)
    func key(_ name: String, _ mods: [String], _ virtual: Int) throws -> KeyStroke {
      try KeyWatch.Binding(
        parent: 11, target: 12, launched: 1, tag: 13, code: CGKeyCode(virtual),
        hold: KeyWatch.heldLimit, key: name, modifiers: mods
      ).heldKey(layout: { layout }).stroke
    }
    for (parent, target, launched, tag) in [(11, 11, 1, 13), (1, 12, 1, 13),
      (11, 1, 1, 13), (11, 12, 0, 13), (11, 12, 1, 0)] {
      let invalid = KeyWatch.Binding(parent: pid_t(parent), target: pid_t(target),
        launched: UInt64(launched), tag: Int64(tag), code: CGKeyCode(kVK_LeftArrow),
        hold: KeyWatch.heldLimit, key: "ArrowLeft", modifiers: [])
      XCTAssertThrowsError(try invalid.heldKey(layout: { layout }))
      XCTAssertFalse(invalid.valid)
    }
    // Only a cross-request hold may delegate key release to another process.
    for key in ["Space", "ArrowLeft"] {
      let code = CGKeyCode(key == "Space" ? kVK_Space : kVK_LeftArrow)
      let single = KeyWatch.Binding(parent: 11, target: 12, launched: 1, tag: 13,
        code: code, hold: 1, key: key, modifiers: [])
      XCTAssertThrowsError(try single.heldKey(layout: { layout }).stroke, key)
    }
    for (name, virtual, flag) in [
      ("meta", kVK_Command, CGEventFlags.maskCommand), ("ctrl", kVK_Control, .maskControl),
      ("alt", kVK_Option, .maskAlternate), ("shift", kVK_Shift, .maskShift),
    ] {
      XCTAssertEqual(try key(name, [], virtual).flags, flag)
      XCTAssertThrowsError(try key(name, [name], virtual))
      XCTAssertThrowsError(try key(name, [], kVK_ANSI_A))
    }
    XCTAssertEqual(try key("ArrowLeft", ["shift"], kVK_LeftArrow).flags, [.maskShift, .maskNumericPad])
    for (name, mods, virtual) in [
      ("ArrowLeft", ["ctrl"], kVK_LeftArrow), ("Tab", ["meta"], kVK_Tab),
      ("v", ["meta"], kVK_ANSI_V), ("x", ["meta"], kVK_ANSI_X),
      ("c", ["ctrl"], kVK_ANSI_C), ("a", [], kVK_ANSI_A), ("Space", [], kVK_Space),
      ("Enter", [], kVK_Return), ("Return", ["meta"], kVK_Return),
      ("ArrowLeft", ["shift", "shift"], kVK_LeftArrow),
    ] {
      XCTAssertThrowsError(try key(name, mods, virtual), name)
    }
    for button in [PointerRequest.Button.left, .right, .middle] {
      func valid(clicks: Int = 1, end: CGPoint? = nil) -> Bool {
        KeyWatch.Binding(
          parent: 11, target: 12, launched: 1, tag: 13, code: 0, hold: KeyWatch.heldLimit,
          pointer: PointerPair(button: button, flags: 0, clicks: clicks, start: .zero, end: end)
        ).valid
      }
      XCTAssertTrue(valid())
      XCTAssertFalse(valid(clicks: 2))
      XCTAssertFalse(valid(end: CGPoint(x: 10, y: 10)))
    }
  }

  func testHeldReceiptOnlyConfirmsTheOriginalProcessAndOneRelease() throws {
    let layout = KeyboardLayout(id: "fixture", data: Data(), keyboard: 0)
    for name in ["shift", "ArrowLeft"] {
      let key = try HeldKey(name, ["alt"], layout: layout)
      for fault in ["none", "foreignDown", "foreignUp", "missingTarget", "duplicate", "orphan"] {
        let receipt = HeldKeyReceipt(key, sender: 42, target: 77, tag: 99)
        func observe(down: Bool, target: Int64) {
          let modifier = name == "shift"
          let type: CGEventType = modifier ? .flagsChanged : down ? .keyDown : .keyUp
          receipt.observe(type, eventType: type, flags: modifier && !down ? key.prior : key.stroke.flags) {
            switch $0 {
            case .eventSourceUserData: return 99
            case .eventSourceUnixProcessID: return down ? 42 : Int64(getpid())
            case .eventTargetUnixProcessID: return target
            case .keyboardEventKeycode: return Int64(key.stroke.code)
            default: return 0
            }
          }
        }
        if fault != "orphan" { observe(down: true, target: fault == "foreignDown" ? 88 : 77) }
        XCTAssertEqual(receipt.held, fault != "foreignDown" && fault != "orphan")
        if fault == "duplicate" { observe(down: true, target: 77) }
        observe(down: false, target: fault == "foreignUp" ? 88 : fault == "missingTarget" ? 0 : 77)
        if fault != "none" { observe(down: false, target: 77) }
        XCTAssertEqual(receipt.received(), fault == "none", fault)
        XCTAssertFalse(receipt.received())
      }
    }
  }

  func testHeartbeatAndOwnershipGateRelease() throws {
    for reason in ["timeout", "physical", "target", "missing", "wrong", "duplicate", "invalid", "missingUp", "success", "held"] {
      var sockets: [Int32] = [-1, -1]
      try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
      let sender = try WatchLink(sockets[0])
      let watcher = try WatchLink(sockets[1])
      let receipt = try HeldKeyReceipt.left(shift: false)
      let (down, up) = try receipt.events()
      if reason != "missing" { receipt.observe(.keyDown, down) }
      XCTAssertTrue(sender.send(Data([reason == "invalid" ? 9 : 1])))
      if reason != "timeout" { sender.end() }
      var count = 0
      let start = DispatchTime.now()
      var failures = [InputDiagnostic.ReleaseProblem]()
      let ok = KeyWatch.monitor(
        watcher, hold: reason == "held" ? 5000 : 1000, receipt: receipt,
        onFailure: { failures.append($0) },
        canRelease: { reason != "physical" && reason != "target" }
      ) {
        count += 1
        if reason == "held" { XCTAssertEqual(sender.read(0), Data([4])) }
        if reason == "missingUp" { return }
        if reason == "wrong" { up.flags = [.maskCommand] }
        receipt.observe(.keyUp, up)
        if reason == "duplicate" { receipt.observe(.keyUp, up) }
      }
      let expected: [String: InputDiagnostic.ReleaseProblem] = [
        "missing": .missingDown, "wrong": .invalidUp, "duplicate": .invalidUp,
        "physical": .unsafeRelease, "target": .unsafeRelease, "invalid": .channel,
        "timeout": .heartbeat, "missingUp": .missingUp,
      ]
      XCTAssertEqual(failures, expected[reason].map { [$0] } ?? [], reason)
      XCTAssertEqual(ok, reason == "success" || reason == "held", reason)
      XCTAssertEqual(count, ["physical", "target", "missing", "invalid"].contains(reason) ? 0 : 1, reason)
      XCTAssertLessThan(DispatchTime.now(), start + .milliseconds(850))
    }
  }
}

extension KeyWatchTests {
  func testForegroundPairNeverUsesAnotherFencesMarkerOrReplaysAfterStop() throws {
    let base = FileManager.default.temporaryDirectory
    let files = (0..<2).map { _ in base.appendingPathComponent("stage4-A034-" + ref()) }
    defer { for file in files { try? FileManager.default.removeItem(at: file) } }
    let login = try LoginLock(path: files[0].path)
    let foreign = try LoginLock(path: files[1].path)
    let fence = SessionFence(activity: { 0 })
    try fence.protectKeys(login.marker)
    try fence.open("pair", 1)
    for reason in ["foreign", "revoked", "lateStop"] {
      let owner = KeyGuardian.Owner(lease: "pair", action: reason, epoch: 1)
      var trace = [String]()
      let result = try fence.dispatch(owner.lease, epoch: owner.epoch, action: reason, activity: 0) {
        KeyStroke.send(("down", "up"), in: fence, owner: owner,
          marker: reason == "foreign" ? foreign.marker : login.marker,
          alive: { fence.holding(owner, activity: 0) }, ready: { reason != "revoked" },
          down: { event in
            trace.append(event)
            fence.keys.cancel(owner.action)
          }, release: { event in
            XCTAssertNil(try? login.marker.snapshot())
            trace.append(event)
            return true
          })
      }
      XCTAssertEqual(result, reason == "lateStop" ? .interrupted : .refused)
      XCTAssertEqual(trace, reason == "lateStop" ? ["down", "up"] : [])
      XCTAssertTrue(try login.marker.snapshot().isEmpty)
      XCTAssertTrue(try foreign.marker.snapshot().isEmpty)
    }
  }
}
