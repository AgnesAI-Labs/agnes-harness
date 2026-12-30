import CoreGraphics
import XCTest
@testable import MacPrivateAPI

final class MacPrivateAPITests: XCTestCase {
  private let host = PrivateAPIHost(build: "test-build", arch: "arm64", wordSize: 8)
  private let all = Set(PrivateSymbol.allCases)
  private let routes: Set<PrivateMechanism> = [.privatePID, .publicPID, .windowPointer]
  private let receipts: Set<PrivateAcceptance.Receipt> = [
    .process(.skyLight), .window(.skyLight), .process(.coreGraphics), .window(.coreGraphics),
  ]
  private var transports: [(Set<PrivateSymbol>, PrivateAvailability.Delivery)] {
    [(all, .skyLight), (all.subtracting([.postPID]), .coreGraphics)]
  }

  // No CGEvent, WindowServerAPI instance or system permission probe in these tests.
  private enum Call: Equatable {
    case point(CGFloat, CGFloat)
    case field(UInt32, Int64)
    case timestamp(UInt64)
    case target(CGEventField, Int64)
    case post(PrivateAvailability.Delivery, pid_t)
  }

  private final class Event: PIDEventRecord {
    let type: CGEventType
    var location: CGPoint
    let clicks, button: Int64
    var calls = [Call]()
    var timestamp: UInt64 = 0 { didSet { calls.append(.timestamp(timestamp)) } }

    init(_ type: CGEventType, _ clicks: Int64 = 0, _ button: Int64 = 0,
      at point: CGPoint = CGPoint(x: -20.25, y: 10.5))
    {
      self.type = type
      self.clicks = clicks
      self.button = button
      location = point
    }

    func getIntegerValueField(_ field: CGEventField) -> Int64 {
      switch field {
      case .mouseEventClickState: return clicks
      case .mouseEventButtonNumber: return button
      default: XCTFail("Unexpected input field \(field)"); return -1
      }
    }

    func setIntegerValueField(_ field: CGEventField, value: Int64) {
      calls.append(.target(field, value))
    }
  }

  private typealias Router = PIDEventRouter<Event>
  private typealias Input = Router.Input
  private let window = (id: CGWindowID(0xF1234567), bounds: CGRect(x: -25, y: 10, width: 20, height: 10))
  private var proof: PrivateAcceptance { .init(host: host, mechanisms: routes, receipts: receipts) }
  private var copies = [Event]()
  private var permission = true
  private var tick: UInt64 = 700

  private func router(_ symbols: Set<PrivateSymbol>, disabled: Set<PrivateMechanism> = []) -> Router {
    Router(availability: .init(host: host, symbols: symbols, disabled: disabled),
      duplicate: { event in
        let copy = Event(event.type, event.clicks, event.button, at: event.location)
        self.copies.append(copy)
        return copy
      },
      privatePost: { { pid, event in event.calls.append(.post(.skyLight, pid)) } },
      publicPost: { pid, event in event.calls.append(.post(.coreGraphics, pid)) },
      localPoint: { { event, x, y in event.calls.append(.point(x, y)) } },
      integerField: { { event, key, value in event.calls.append(.field(key, value)) } },
      permitted: { self.permission }, uptime: { self.tick })
  }

  func testWindowGroupStampsEveryCopyBeforePostingOnItsAdmittedRoute() throws {
    let source = Event(.leftMouseDown, 2)
    let events = [
      Input(Event(.mouseMoved), group: 17, number: 2),
      Input(source, group: 17, number: 3),
      Input(Event(.leftMouseUp, 2), group: 17, number: 3),
      Input(Event(.rightMouseDown, 1, 1)), Input(Event(.otherMouseUp, 1, 2)),
      Input(Event(.leftMouseDown, 1), drag: true), Input(Event(.leftMouseDragged, 1)),
      Input(Event(.leftMouseUp, 1), drag: true), Input(Event(.scrollWheel, at: window.bounds.origin)),
    ]
    let mouse: [[Call]] = [
      [.field(1, 0), .field(3, 0), .field(7, 3), .field(58, 17), .field(0, 2)],
      [.field(1, 2), .field(3, 0), .field(7, 3), .field(58, 17), .field(0, 3)],
      [.field(1, 2), .field(3, 0), .field(7, 3), .field(58, 17), .field(0, 3)],
      [.field(1, 1), .field(3, 1), .field(7, 3)],
      [.field(1, 1), .field(3, 2), .field(7, 3)],
      [.field(1, 1), .field(3, 0), .field(7, 0)],
      [.field(1, 1), .field(3, 0), .field(7, 0)],
      [.field(1, 1), .field(3, 0), .field(7, 0)], [],
    ]
    for (symbols, route) in transports {
      copies.removeAll()
      source.location = CGPoint(x: -20.25, y: 10.5)
      let prepared = try XCTUnwrap(router(symbols).prepare(events, pid: 123, window: window,
        accepted: proof, postAllowed: true, isolatedOwnedSample: true))
      source.location = .zero
      XCTAssertTrue(source.calls.isEmpty)
      let id = Int64(window.id)
      let expected = mouse.enumerated().map { i, fields -> [Call] in
        let point: Call = i == 8 ? .point(0, 0) : .point(4.75, 0.5)
        return [point, .field(40, 123), .field(51, id), .field(91, id), .field(92, id)] + fields
      }
      XCTAssertEqual(copies.map(\.calls), expected)
      XCTAssertEqual(prepared.count, events.count)
      for (index, event) in prepared.enumerated() {
        tick += 1
        XCTAssertEqual(event.delivery, route)
        XCTAssertTrue(event.post(postAllowed: true))
        XCTAssertFalse(event.post(postAllowed: true))
        XCTAssertEqual(copies[index].calls, expected[index] + [
          .timestamp(tick), .target(.eventTargetUnixProcessID, 123), .post(route, 123),
        ])
      }
    }
  }

  func testProcessEventsRequireFreshPermissionAndCannotBeRetried() throws {
    let app = try XCTUnwrap(PrivateAcceptance.applicationInput(host: host))
    let pair = [Input(Event(.keyDown)), Input(Event(.keyUp))]
    let legacy = all.subtracting([.postPID])
    XCTAssertTrue(router(legacy).availability.usePublicApplicationInput)
    XCTAssertFalse(router(legacy, disabled: [.publicPID]).availability.usePublicApplicationInput)
    XCTAssertFalse(router(all, disabled: [.privatePID]).availability.usePublicApplicationInput)
    XCTAssertNil(router(all).prepare(pair, pid: 42, accepted: app, postAllowed: false))
    XCTAssertNil(router(all, disabled: [.privatePID]).prepare(pair, pid: 42,
      accepted: app, postAllowed: true))
    XCTAssertNil(router(all).prepare([Input(Event(.mouseMoved))], pid: 42, window: window,
      accepted: app, postAllowed: true))
    let preparedPair = try XCTUnwrap(router(all).prepare(pair, pid: 42, accepted: app, postAllowed: true))
    XCTAssertEqual(preparedPair.map(\.delivery), [.skyLight, .skyLight])
    let events = [Input(Event(.flagsChanged)), Input(Event(.keyDown)), Input(Event(.keyUp))]
    for (symbols, route) in transports {
      copies.removeAll()
      let api = router(symbols.subtracting([.integerField, .localPoint]), disabled: [.windowPointer])
      let prepared = try XCTUnwrap(api.prepare(events, pid: 42,
        accepted: proof, postAllowed: true, isolatedOwnedSample: true))
      XCTAssertEqual(prepared.count, 3)
      XCTAssertTrue(prepared[0].post(postAllowed: true))
      XCTAssertFalse(prepared[1].post(postAllowed: false))
      permission = false
      XCTAssertFalse(prepared[2].post(postAllowed: true))
      permission = true
      for event in prepared { XCTAssertFalse(event.post(postAllowed: true)) }
      XCTAssertEqual(copies.map(\.calls), [
        [.timestamp(tick), .target(.eventTargetUnixProcessID, 42), .post(route, 42)], [], [],
      ])
    }
  }

  func testInvalidGroupCannotStampAPrefixOrChangeRoute() {
    let move = Input(Event(.mouseMoved))
    let key = Input(Event(.keyDown))
    let api = router(all)
    XCTAssertNil(api.prepare([move], pid: 42, accepted: proof, postAllowed: true))
    XCTAssertNil(api.prepare([], pid: 42, window: window, accepted: proof, postAllowed: true))
    for pid in [-1, 0, 1] as [pid_t] {
      XCTAssertNil(api.prepare([key], pid: pid, accepted: proof, postAllowed: true))
    }
    for invalid in [
      key, Input(Event(.mouseMoved, at: CGPoint(x: -5, y: 10))),
      Input(Event(.mouseMoved, at: CGPoint(x: -25, y: 20))),
      Input(Event(.mouseMoved, at: CGPoint(x: -25.1, y: 10))),
      Input(Event(.mouseMoved, at: CGPoint(x: CGFloat.nan, y: 12))),
      Input(Event(.scrollWheel), number: 2), Input(Event(.rightMouseDown, 1, 0)),
      Input(Event(.otherMouseUp, 2, 2)), Input(Event(.leftMouseDown, 0)),
    ] {
      XCTAssertNil(api.prepare([move, invalid], pid: 42, window: window, accepted: proof, postAllowed: true))
    }
    for target: (CGWindowID, CGRect) in [(0, window.bounds), (1, .zero), (1, .infinite)] {
      XCTAssertNil(api.prepare([move], pid: 42, window: target, accepted: proof, postAllowed: true))
    }
    // Subtracting the origin can round a point on maxX back inside the window.
    let fractional = CGRect(x: 1024, y: 30, width: 200.3, height: 50)
    let edge = Input(Event(.mouseMoved, at: CGPoint(x: fractional.maxX, y: fractional.midY)))
    XCTAssertNil(api.prepare([edge], pid: 42, window: (1, fractional), accepted: proof, postAllowed: true))
    var failing = api
    failing.duplicate = { $0.type == .scrollWheel ? nil : api.duplicate($0) }
    XCTAssertNil(failing.prepare([move, Input(Event(.scrollWheel))], pid: 42,
      window: window, accepted: proof, postAllowed: true))
    XCTAssertTrue(copies.allSatisfy { $0.calls.isEmpty })
  }

  func testUnacceptedOrMissingEventExportsNeverFallBack() {
    let move = [Input(Event(.mouseMoved))]
    for (symbols, delivery) in transports {
      let api = router(symbols)
      let rejected = PrivateAcceptance(host: host, mechanisms: routes,
        receipts: receipts.subtracting([.window(delivery)]))
      let changed = PrivateAcceptance(host: .init(build: "other", arch: host.arch, wordSize: 8),
        mechanisms: routes, receipts: receipts)
      for evidence in [nil, rejected, changed] {
        XCTAssertNil(api.prepare(move, pid: 42, window: window, accepted: evidence,
          postAllowed: true, isolatedOwnedSample: true))
      }
      permission = false
      XCTAssertNil(api.prepare(move, pid: 42, window: window, accepted: proof,
        postAllowed: true, isolatedOwnedSample: true))
      permission = true
      XCTAssertNil(api.prepare(move, pid: 42, window: window, accepted: proof,
        postAllowed: false, isolatedOwnedSample: true))
      let transport: PrivateMechanism = delivery == .skyLight ? .privatePID : .publicPID
      for rejected in [router(symbols, disabled: [transport]), router(symbols, disabled: [.windowPointer]),
        router(symbols.subtracting([.integerField])), router(symbols.subtracting([.localPoint]))]
      {
        XCTAssertNil(rejected.prepare(move, pid: 42, window: window, accepted: proof,
          postAllowed: true, isolatedOwnedSample: true))
      }
    }
    XCTAssertNil(router(all.subtracting([.postPID])).prepare(move, pid: 42, window: window,
      accepted: proof, postAllowed: true))
    for missing in [PrivateSymbol.postPID, .localPoint, .integerField] {
      var api = router(all)
      if missing == .postPID { api.privatePost = { nil } }
      if missing == .localPoint { api.localPoint = { nil } }
      if missing == .integerField { api.integerField = { nil } }
      XCTAssertNil(api.prepare(move, pid: 42, window: window, accepted: proof,
        postAllowed: true, isolatedOwnedSample: true))
    }
    XCTAssertTrue(copies.allSatisfy { $0.calls.isEmpty })
  }

  func testProcessDeliveryDoesNotProveWindowRoutingOrFocus() {
    let proof = PrivateAcceptance(host: host, mechanisms: routes, receipts: receipts)
    for (symbols, route) in transports {
      for missing in [PrivateSymbol.localPoint, .integerField] {
        let state = PrivateAvailability(host: host, symbols: symbols.subtracting([missing]))
        XCTAssertEqual(state.delivery(proof, window: false, postAllowed: true, isolatedOwnedSample: true), route)
        XCTAssertNil(state.delivery(proof, window: true, postAllowed: true, isolatedOwnedSample: true))
        XCTAssertFalse(state.allows(.windowPointer, proof))
        XCTAssertFalse(state.allows(.exactFocus, proof))
      }
    }
    let fallback = PrivateAvailability(host: host, symbols: all.subtracting([.postPID]))
    let privateOnly = PrivateAcceptance(host: host, mechanisms: [.privatePID, .windowPointer], receipts: receipts)
    XCTAssertNil(fallback.delivery(privateOnly, window: true, postAllowed: true, isolatedOwnedSample: true))
    XCTAssertFalse(fallback.allows(.windowPointer, privateOnly))
    let approved = PrivateAcceptance(host: host, mechanisms: [.publicPID, .windowPointer], receipts: receipts)
    XCTAssertEqual(fallback.delivery(approved, window: true, postAllowed: true, isolatedOwnedSample: true), .coreGraphics)
    XCTAssertNil(fallback.delivery(approved, window: false, postAllowed: true))
    let publicOnly = PrivateAvailability(host: host, symbols: [], disabled: [.privatePID])
    XCTAssertEqual(publicOnly.delivery(approved, window: false, postAllowed: true, isolatedOwnedSample: true), .coreGraphics)
    XCTAssertNil(publicOnly.delivery(approved, window: true, postAllowed: true, isolatedOwnedSample: true))
    XCTAssertNil(publicOnly.delivery(nil, window: false, postAllowed: true, isolatedOwnedSample: true))
    let present = PrivateAvailability(host: host, symbols: all)
    XCTAssertNil(present.delivery(approved, window: true, postAllowed: true, isolatedOwnedSample: true))
    XCTAssertFalse(present.allows(.publicPID, approved))
    XCTAssertFalse(present.allows(.windowPointer, approved))
  }

  func testKeyboardFormRequiresItsOwnReceiverAndChordEvidence() {
    let state = PrivateAvailability(host: host, symbols: all)
    let mechanisms = routes.union([.axIdentity, .keyboard])
    typealias Stroke = PrivateAcceptance.Stroke
    func stroke(_ pid: pid_t = 42, _ launched: UInt64 = 9, _ window: UInt32 = 8,
      _ key: String = "shift+Tab", _ code: UInt16 = 48, _ flags: UInt64 = 131072
    ) -> Stroke {
      Stroke(pid: pid, launched: launched, window: window, key: key, code: code, flags: flags)
    }
    let target = stroke()
    let sequence = PrivateAcceptance.Receipt.keyboard(.skyLight, target, .sequence)
    let flags = PrivateAcceptance.Receipt.keyboard(.skyLight, target, .flags)
    func proof(_ extra: [PrivateAcceptance.Receipt]) -> PrivateAcceptance {
      PrivateAcceptance(host: host, mechanisms: mechanisms, receipts: receipts.union(extra))
    }
    XCTAssertEqual(state.keyboard(proof([sequence]), target, postAllowed: true), .sequence)
    XCTAssertEqual(state.keyboard(proof([flags, sequence]), target, postAllowed: true), .flags)
    XCTAssertNil(state.keyboard(proof([]), target, postAllowed: true))
    XCTAssertNil(state.keyboard(proof([flags]), target, postAllowed: false))
    XCTAssertNil(state.keyboard(proof([.keyboard(.coreGraphics, target, .flags)]), target, postAllowed: true))
    for other in [stroke(43), stroke(42, 10), stroke(42, 9, 10), stroke(42, 9, 8, "Tab"),
      stroke(42, 9, 8, "shift+Tab", 49), stroke(42, 9, 8, "shift+Tab", 48, 0)] {
      XCTAssertNil(state.keyboard(proof([sequence, flags]), other, postAllowed: true))
    }
    for missing in [PrivateMechanism.keyboard, .axIdentity, .privatePID] {
      let disabled = PrivateAvailability(host: host, symbols: all, disabled: [missing])
      XCTAssertNil(disabled.keyboard(proof([sequence, flags]), target, postAllowed: true))
    }
    let noProcess = PrivateAcceptance(host: host, mechanisms: mechanisms, receipts: [sequence])
    XCTAssertNil(state.keyboard(noProcess, target, postAllowed: true))
  }

  func testCompatibleMechanismsAloneDoNotProveReceipt() {
    for (symbols, route) in transports {
      let state = PrivateAvailability(host: host, symbols: symbols)
      let proof = PrivateAcceptance(host: host, mechanisms: routes, receipts: receipts)
      XCTAssertEqual(state.allows(.publicPID, proof), route == .coreGraphics)
      XCTAssertEqual(state.allows(.privatePID, proof), route == .skyLight)
      XCTAssertNil(state.delivery(proof, window: false, postAllowed: false, isolatedOwnedSample: true))
      XCTAssertEqual(state.delivery(proof, window: true, postAllowed: true, isolatedOwnedSample: true), route)
      for evidence in [[], receipts.subtracting([.process(route)])] {
        let missing = PrivateAcceptance(host: host, mechanisms: routes, receipts: evidence)
        XCTAssertNil(state.delivery(missing, window: false, postAllowed: true, isolatedOwnedSample: true))
        XCTAssertNil(state.delivery(missing, window: true, postAllowed: true, isolatedOwnedSample: true))
      }
      let pidOnly = PrivateAcceptance(host: host, mechanisms: routes, receipts: receipts.subtracting([.window(route)]))
      XCTAssertEqual(state.delivery(pidOnly, window: false, postAllowed: true, isolatedOwnedSample: true), route)
      XCTAssertNil(state.delivery(pidOnly, window: true, postAllowed: true, isolatedOwnedSample: true))
      let disabled = PrivateAvailability(
        host: host, symbols: symbols, disabled: [route == .skyLight ? .privatePID : .publicPID])
      XCTAssertNil(disabled.delivery(proof, window: false, postAllowed: true, isolatedOwnedSample: true))
      XCTAssertFalse(disabled.allows(.windowPointer, proof))
    }
  }

  func testUnknownBuildChangedABIAndDisabledMechanismsFailIndependently() {
    let state = PrivateAvailability(host: host, symbols: all, disabled: [.windowPointer, .axIdentity])
    let mechanisms: Set<PrivateMechanism> = [.axIdentity, .windowPointer, .privatePID]
    let approved = PrivateAcceptance(host: host, mechanisms: mechanisms, receipts: receipts)
    XCTAssertFalse(state.allows(.axIdentity, approved))
    XCTAssertNil(state.delivery(approved, window: true, postAllowed: true))
    XCTAssertEqual(state.delivery(approved, window: false, postAllowed: true), .skyLight)
    XCTAssertNil(state.delivery(nil, window: false, postAllowed: true))
    let focus = PrivateAcceptance(host: host, mechanisms: [.exactFocus], receipts: [.exactFocusL2])
    XCTAssertFalse(PrivateAvailability(host: host, symbols: []).allows(.exactFocus, focus))
    XCTAssertFalse(state.allows(.exactFocus, .init(host: host, mechanisms: [.exactFocus], receipts: receipts)))
    XCTAssertTrue(state.allows(.exactFocus, focus))
    for other in [
      PrivateAPIHost(build: "new-build", arch: "arm64", wordSize: 8),
      PrivateAPIHost(build: host.build, arch: "x86_64", wordSize: 8),
    ] {
      let changed = PrivateAvailability(host: other, symbols: all)
      XCTAssertNil(changed.delivery(approved, window: false, postAllowed: true))
      XCTAssertFalse(changed.allows(.axIdentity, approved))
      XCTAssertFalse(changed.allows(.exactFocus, focus))
    }
    for unsupported in [
      PrivateAPIHost(build: host.build, arch: "unknown", wordSize: 8),
      PrivateAPIHost(build: host.build, arch: "arm64", wordSize: 4),
      PrivateAPIHost(build: "", arch: "arm64", wordSize: 8),
    ] {
      let matching = PrivateAcceptance(host: unsupported, mechanisms: mechanisms, receipts: receipts)
      let changed = PrivateAvailability(host: unsupported, symbols: all)
      XCTAssertNil(changed.delivery(matching, window: false, postAllowed: true))
      XCTAssertFalse(changed.allows(.axIdentity, matching))
      XCTAssertFalse(changed.canQuery(.membership))
    }
  }

  func testExactFocusNeedsWindowOwnerSymbolsAndIndependentL2Evidence() {
    let focus = PrivateAcceptance(host: host, mechanisms: [.exactFocus], receipts: [.exactFocusL2])
    let owner: Set<String> = ["CGSMainConnectionID", "SLSGetWindowOwner", "SLSGetConnectionPSN",
      "SLPSPostEventRecordTo"]
    let pointer: Set<String> = ["SLEventPostToPid", "CGEventSetWindowLocation", "SLEventSetIntegerValueField"]
    func state(_ sky: Set<String>, services: Set<String> = ["GetProcessPID"],
      disabled: Set<PrivateMechanism> = []) -> PrivateAvailability {
      let resolved = WindowServerAPI.resolve(
        skyLight: { sky.contains($0) ? $0 : nil }, services: { services.contains($0) ? $0 : nil })
      return PrivateAvailability(host: host, symbols: Set(resolved.keys), disabled: disabled)
    }
    for front in ["SLPSSetFrontProcessWithOptions", "_SLPSSetFrontProcessWithOptions"] {
      let required = owner.union([front])
      XCTAssertTrue(state(required).allows(.exactFocus, focus))
      XCTAssertFalse(state(required).allows(.exactFocus, nil))
      XCTAssertFalse(state(required, disabled: [.exactFocus]).allows(.exactFocus, focus))
      XCTAssertFalse(state(required.union(["GetProcessPID"]), services: []).allows(.exactFocus, focus))
      for missing in required {
        let partial = state(required.subtracting([missing]).union(pointer),
          services: ["GetProcessPID", "GetProcessForPID", missing])
        XCTAssertFalse(partial.allows(.exactFocus, focus), missing)
        XCTAssertEqual(partial.delivery(proof, window: true, postAllowed: true), .skyLight, missing)
      }
    }
  }

  func testResolveFrameworkExportsAndAliasesIndependently() {
    let queries: [PrivateSymbol: String] = [
      .spaces: "CopySpacesForWindows", .display: "CopyManagedDisplayForWindow",
      .displaySpaces: "CopyManagedDisplaySpaces", .currentSpace: "ManagedDisplayGetCurrentSpace",
      .orderedIn: "WindowIsOrderedIn",
    ]
    let fixed: [PrivateSymbol: String] = [
      .connection: "CGSMainConnectionID", .postPID: "SLEventPostToPid",
      .localPoint: "CGEventSetWindowLocation", .integerField: "SLEventSetIntegerValueField",
    ]
    let ax = "_AXUIElementGetWindow"
    func resolve(_ exports: Set<String>, axAvailable: Bool = true) -> [PrivateSymbol: String] {
      WindowServerAPI.resolve(
        skyLight: { exports.contains($0) ? $0 : nil },
        services: { axAvailable && $0 == ax ? ax : nil })
    }
    XCTAssertEqual(resolve([]), [.axWindow: ax])
    for prefix in ["SLS", "CGS"] {
      var expected = fixed
      for (symbol, suffix) in queries { expected[symbol] = prefix + suffix }
      let exports = Set(expected.values)
      XCTAssertEqual(resolve(exports, axAvailable: false), expected)
      expected[.axWindow] = ax
      for name in exports {
        XCTAssertEqual(resolve(exports.subtracting([name])), expected.filter { $0.value != name }, name)
      }
    }
    let mixed = resolve(["SLSCopySpacesForWindows", "CGSCopySpacesForWindows", "CGSWindowIsOrderedIn"])
    XCTAssertEqual(mixed[.spaces], "SLSCopySpacesForWindows")
    XCTAssertEqual(mixed[.orderedIn], "CGSWindowIsOrderedIn")
  }

  func testDesktopWindowIdentityAcceptanceIsReadOnlyOnly() throws {
    let proof = try XCTUnwrap(PrivateAcceptance.windowIdentity())
    XCTAssertEqual(proof.host, .running())
    XCTAssertEqual(proof.mechanisms, [.axIdentity])
    let state = PrivateAvailability(host: .running(), symbols: all)
    XCTAssertTrue(state.allows(.axIdentity, proof))
    for mechanism in [PrivateMechanism.keyboard, .windowPointer, .privatePID, .publicPID, .exactFocus] {
      XCTAssertFalse(state.allows(mechanism, proof), "\(mechanism)")
    }
  }

  func testReadOnlyDependenciesRemainIndependent() {
    for missing in PrivateSymbol.allCases {
      let state = PrivateAvailability(host: host, symbols: all.subtracting([missing]))
      XCTAssertEqual(state.canQuery(.order), ![.connection, .orderedIn].contains(missing))
      XCTAssertEqual(state.canQuery(.displaySpaces), ![.connection, .displaySpaces].contains(missing))
      XCTAssertEqual(state.canQuery(.windowSpaces), ![.connection, .spaces].contains(missing))
      XCTAssertEqual(state.canQuery(.displayCurrentSpace), ![.connection, .display, .currentSpace].contains(missing))
      XCTAssertEqual(state.canQuery(.membership), ![.connection, .spaces, .display, .currentSpace].contains(missing))
      XCTAssertEqual(state.allows(.axIdentity, .init(host: host, mechanisms: [.axIdentity])), missing != .axWindow)
    }
    let disabled = PrivateAvailability(host: host, symbols: all, disabled: [.membership])
    XCTAssertFalse(disabled.canQuery(.windowSpaces))
    XCTAssertFalse(disabled.canQuery(.displayCurrentSpace))
    XCTAssertTrue(disabled.canQuery(.order))
    XCTAssertTrue(disabled.canQuery(.displaySpaces))
  }
}
