import AppKit
import XCTest

@testable import CUAFeatures

final class PixelObservationTests: XCTestCase {
  private func observation(
    target: String = "window",
    expires: ContinuousClock.Instant = .now + .seconds(15),
    revision: [String: Int]? = nil,
    now: ContinuousClock.Instant = .now
  ) -> PixelObservation {
    let bounds = CGRect(x: 10, y: 20, width: 200, height: 120)
    return PixelObservation(
      target: target, window: 7, pid: 42, bounds: bounds,
      geometry: FrameGeometry(bounds: bounds, width: 200, height: 120),
      regions: [CGRect(x: 0, y: 0, width: 200, height: 120)],
      snapshotId: "shot", expires: expires,
      revision: revision ?? ["controlEpoch": 1, "grantRevision": 1, "geometryRevision": 1, "observationSeq": 1])
  }

  func testScreenshotOnlyObservationSurvivesExpirySweepAndInvalidatesOnGrantOrTime() {
    let store = EvidenceStore()
    let start = ContinuousClock.now
    store.recordPixel(observation(expires: start + .seconds(15)))
    store.evictExpired(grant: 1, epoch: 1, now: start + .seconds(1))
    XCTAssertNotNil(store.pixelObservation("window"))
    store.evictExpired(grant: 2, epoch: 1, now: start + .seconds(1))
    XCTAssertNil(store.pixelObservation("window"))

    store.recordPixel(observation(expires: start + .seconds(15)))
    store.evictExpired(grant: 1, epoch: 2, now: start + .seconds(1))
    XCTAssertNil(store.pixelObservation("window"))

    store.recordPixel(observation(expires: start + .seconds(15)))
    store.evictExpired(grant: 1, epoch: 1, now: start + .seconds(16))
    XCTAssertNil(store.pixelObservation("window"))
  }

  func testPixelObservationNeedsThePublishedWindowOrMetadataToken() {
    let store = EvidenceStore()
    let start = ContinuousClock.now
    store.recordPixel(observation(expires: start + .seconds(15)))
    store.retain(WindowStore())
    XCTAssertNil(store.pixelObservation("window"))

    store.recordPixel(observation(expires: start + .seconds(15)))
    store.evictExpired(grant: 1, epoch: 1, now: start + .seconds(1))
    store.retire("window")
    XCTAssertNil(store.pixelObservation("window"))
  }

  func testPointerRequestBindsResolvedTargetInsteadOfPublicId() throws {
    let request = try PointerRequest(
      method: "click", params: ["appHandle": "a", "windowId": "182257", "x": 10, "y": 20],
      resolvingWindowId: "internal-token")
    XCTAssertEqual(request.windowId, "internal-token")
  }
}
