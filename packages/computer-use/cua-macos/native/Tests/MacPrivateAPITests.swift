import XCTest
@testable import MacPrivateAPI

final class MacPrivateAPITests: XCTestCase {
  private let host = PrivateAPIHost(build: "test-build", arch: "arm64", wordSize: 8)
  private let all = Set(PrivateSymbol.allCases)

  func testProcessDeliveryDoesNotProveWindowRoutingOrFocus() {
    for missing in [PrivateSymbol.localPoint, .integerField] {
      let state = PrivateAvailability(host: host, symbols: all.subtracting([missing]))
      let proof = PrivateAcceptance(host: host, mechanisms: [.privatePID, .windowPointer])
      XCTAssertEqual(state.delivery(proof, window: false), .skyLight)
      XCTAssertNil(state.delivery(proof, window: true))
      XCTAssertFalse(state.allows(.exactFocus, proof))
    }
    let fallback = PrivateAvailability(host: host, symbols: all.subtracting([.postPID]))
    let privateOnly = PrivateAcceptance(host: host, mechanisms: [.privatePID, .windowPointer])
    XCTAssertNil(fallback.delivery(privateOnly, window: true))
    let approved = PrivateAcceptance(host: host, mechanisms: [.publicPID, .windowPointer])
    XCTAssertEqual(fallback.delivery(approved, window: true), .coreGraphics)
    XCTAssertNil(PrivateAvailability(host: host, symbols: all).delivery(approved, window: true))
  }

  func testUnknownBuildChangedABIAndDisabledMechanismsFailIndependently() {
    let state = PrivateAvailability(host: host, symbols: all, disabled: [.windowPointer, .axIdentity])
    let mechanisms: Set<PrivateMechanism> = [.axIdentity, .windowPointer, .privatePID]
    let approved = PrivateAcceptance(host: host, mechanisms: mechanisms)
    XCTAssertFalse(state.allows(.axIdentity, approved))
    XCTAssertNil(state.delivery(approved, window: true))
    XCTAssertEqual(state.delivery(approved, window: false), .skyLight)
    XCTAssertNil(state.delivery(nil, window: false))
    for other in [
      PrivateAPIHost(build: "new-build", arch: "arm64", wordSize: 8),
      PrivateAPIHost(build: host.build, arch: "x86_64", wordSize: 8),
      PrivateAPIHost(build: host.build, arch: "arm64", wordSize: 4),
      PrivateAPIHost(build: "", arch: "arm64", wordSize: 8),
    ] {
      let changed = PrivateAvailability(host: other, symbols: all)
      XCTAssertNil(changed.delivery(approved, window: false))
      XCTAssertFalse(changed.allows(.axIdentity, approved))
    }
  }

  func testReadOnlyDependenciesRemainIndependent() {
    for missing in PrivateSymbol.allCases {
      let state = PrivateAvailability(host: host, symbols: all.subtracting([missing]))
      XCTAssertEqual(state.canQuery(.order), ![.connection, .orderedIn].contains(missing))
      XCTAssertEqual(state.canQuery(.displaySpaces), ![.connection, .displaySpaces].contains(missing))
      XCTAssertEqual(state.canQuery(.membership), ![.connection, .spaces, .display, .currentSpace].contains(missing))
      XCTAssertEqual(state.allows(.axIdentity, .init(host: host, mechanisms: [.axIdentity])), missing != .axWindow)
    }
  }
}
