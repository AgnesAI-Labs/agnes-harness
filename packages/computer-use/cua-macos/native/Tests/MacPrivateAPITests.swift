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
    let focus = PrivateAvailability(host: host, symbols: [])
    XCTAssertFalse(focus.allows(.exactFocus, .init(host: host, mechanisms: [.exactFocus], receipts: receipts)))
    XCTAssertTrue(focus.allows(.exactFocus, .init(host: host, mechanisms: [.exactFocus], receipts: [.exactFocusL2])))
    for other in [
      PrivateAPIHost(build: "new-build", arch: "arm64", wordSize: 8),
      PrivateAPIHost(build: host.build, arch: "x86_64", wordSize: 8),
    ] {
      let changed = PrivateAvailability(host: other, symbols: all)
      XCTAssertNil(changed.delivery(approved, window: false, postAllowed: true))
      XCTAssertFalse(changed.allows(.axIdentity, approved))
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
