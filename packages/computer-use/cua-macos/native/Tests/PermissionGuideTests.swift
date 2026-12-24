#if DEBUG
  import XCTest
  import SwiftUI
  @testable import CUAFeatures

  final class PermissionGuideTests: XCTestCase {
    func testOnlyFreshPreflightAdvancesAndRequestsAreExplicit() async throws {
      try await MainActor.run {
        var probe = Permissions.denied
        let state = try PermissionState(
          verify: { URL(fileURLWithPath: "/fixture.app") }, desktop: { true }, read: { probe })
        XCTAssertEqual(state.selected, .accessibility)
        state.request(.screen) { _ in XCTFail("Wrong step") }
        state.request(.accessibility) { XCTAssertEqual($0, .accessibility) }
        XCTAssertFalse(state.completed)
        state.request(.accessibility) { _ in XCTFail("Repeated prompt") }
        probe = Permissions(accessibility: true, screen: false)
        state.refresh()
        XCTAssertTrue(state.completed)
        XCTAssertFalse(state.probe.ready)
        XCTAssertTrue(Permissions(accessibility: true, screen: true).ready)
        let second = try PermissionState(
          verify: { URL(fileURLWithPath: "/fixture.app") }, desktop: { true }, read: { probe })
        XCTAssertEqual(second.selected, .screen)
        XCTAssertFalse(second.completed)
        state.select(.screen)
        XCTAssertFalse(state.completed)
        state.request(.screen) { XCTAssertEqual($0, .screen) }
        state.refresh()
        XCTAssertFalse(state.completed)
        probe = Permissions(accessibility: false, screen: true)
        state.refresh()
        XCTAssertTrue(state.completed)
        XCTAssertFalse(state.probe.ready)
        let reopened = try PermissionState(
          verify: { URL(fileURLWithPath: "/fixture.app") }, desktop: { true }, read: { probe })
        reopened.select(.screen)
        reopened.request(.screen) { _ in XCTFail("Already granted") }
        XCTAssertTrue(reopened.completed)
        reopened.stop()
        XCTAssertFalse(reopened.completed)
        reopened.request(.screen) { _ in XCTFail("Closed guide") }
        probe = .denied
        state.refresh()
        XCTAssertFalse(state.completed)
        reopened.refresh()
        XCTAssertFalse(reopened.completed)
      }
    }

    @MainActor func testCardFitsBeforePresentationAndGrowsForHelp() throws {
      let state = try PermissionState(
        verify: { URL(fileURLWithPath: "/fixture.app") }, desktop: { true }, read: { .denied })
      let host = NSHostingView(rootView: PermissionGuideView(state: state, width: 580))
      host.sizingOptions = [.intrinsicContentSize]
      let small = host.intrinsicContentSize
      XCTAssertEqual(small.width, 580)
      XCTAssertGreaterThan(small.height, 70)
      state.showHelp = true
      let expanded = NSHostingView(rootView: PermissionGuideView(state: state, width: 580))
      XCTAssertGreaterThan(expanded.intrinsicContentSize.height, small.height)
    }

    func testSettingsWindowMovementMinimizeRestoreAndClose() {
      var tracking = SettingsLifetime()
      let now = ContinuousClock.now
      let frame = CGRect(x: 400, y: 200, width: 720, height: 630)
      let moved = frame.offsetBy(dx: 20, dy: 30)
      XCTAssertEqual(tracking.update(.missing, now: now), .hide)
      XCTAssertEqual(tracking.update(.missing, now: now + .seconds(1)), .hide)
      XCTAssertEqual(tracking.update(.visible(frame), now: now + .seconds(2)), .show(frame))
      XCTAssertEqual(tracking.update(.visible(moved), now: now + .seconds(3)), .show(moved))
      XCTAssertEqual(tracking.update(.hidden, now: now + .seconds(4)), .hide)
      XCTAssertEqual(tracking.update(.hidden, now: now + .seconds(40)), .hide)
      XCTAssertEqual(tracking.update(.visible(frame), now: now + .seconds(41)), .show(frame))
      XCTAssertEqual(tracking.update(.missing, now: now + .seconds(42)), .hide)
      XCTAssertEqual(tracking.update(.missing, now: now + .seconds(43)), .close)
      XCTAssertEqual(tracking.update(.terminated, now: now + .seconds(44)), .close)
    }

    @MainActor func testGuidePrefersBelowThenSideAndStaysOnScreen() {
      let screen = CGRect(x: -1440, y: -160, width: 1440, height: 960)
      let size = CGSize(width: 580, height: 106)
      var settings = CGRect(x: -1360, y: 30, width: 700, height: 680)
      let below = PermissionGuideController.position(size: size, on: screen, beside: settings)
      XCTAssertTrue(screen.contains(below))
      XCTAssertLessThan(below.maxY, settings.minY)
      settings.origin.y = -150
      let side = PermissionGuideController.position(size: size, on: screen, beside: settings)
      XCTAssertGreaterThan(side.minX, settings.maxX)
      XCTAssertTrue(screen.contains(side))
      XCTAssertTrue(
        screen.contains(PermissionGuideController.position(size: size, on: screen, beside: nil)))
    }

    func testGuideRejectsReplacementDesktopLossAndLateGestures() async throws {
      try await MainActor.run {
        let url = URL(fileURLWithPath: "/fixture.app")
        var valid = true
        var desktop = true
        let verify = { () throws -> URL in
          guard valid else { throw Refusal.forbidden }
          return url
        }
        for failure in ["replaced", "locked", "closed"] {
          let state = try PermissionState(verify: verify, desktop: { desktop }, read: { .denied })
          var dismissed = false
          state.dismiss = { dismissed = true }
          XCTAssertEqual(state.current(), url)
          valid = failure != "replaced"
          desktop = failure != "locked"
          if failure == "closed" { state.stop() }
          state.request(.accessibility) { _ in XCTFail("Unsafe request") }
          XCTAssertEqual(state.damaged, failure == "replaced")
          XCTAssertEqual(dismissed, failure == "locked")
          valid = true
          desktop = true
          XCTAssertNil(state.current())
          state.select(.screen)
          XCTAssertEqual(state.selected, .accessibility)
        }
        desktop = false
        XCTAssertThrowsError(
          try PermissionState(
            verify: verify, desktop: { desktop },
            read: {
              XCTFail("Should not probe an inactive desktop")
              return .denied
            }))
        XCTAssertThrowsError(try InstalledApp(), "The test binary is not the installed debug app")
      }
    }
  }
#endif
