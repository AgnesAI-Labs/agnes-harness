import AppKit
import XCTest

@testable import CUAFeatures

final class WindowCatalogTests: XCTestCase {
  private func layer(_ id: CGWindowID, _ level: Int, onScreen: Bool = true,
    owner: pid_t = 22, width: CGFloat = 40) -> WindowLayer {
    WindowLayer(id: id, pid: owner, bounds: CGRect(x: 10, y: 20, width: width, height: 30),
      layer: level, alpha: 1, onScreen: onScreen)
  }

  func testSameFrameWindowsRemainDistinctAndOnlyEligibleFloatingPanelsAreListed() throws {
    let layers = [
      layer(1, 0), layer(2, 0, onScreen: false), layer(3, 4), layer(4, 4, onScreen: false),
      layer(5, 4), layer(6, 1, width: 0), layer(7, 0, owner: 33), layer(8, 1),
    ]
    let records = layers.map { ($0, "Same") }
    let rows = try WindowLayer.metadata(records, pid: 22, associated: []) { id in
      WindowSpace(current: id == 2 || id == 5 ? false : id == 8 ? true : nil, orderedIn: true)
    }
    XCTAssertEqual(rows.map { $0.0.id }, [1, 2, 3, 8])
    XCTAssertNil(rows[0].2.current)
    XCTAssertEqual(rows[1].2.current, false)
    XCTAssertNil(rows[2].2.current)
    let bound = try WindowLayer.metadata(records, pid: 22, associated: [1, 3]) { _ in
      WindowSpace(current: false, orderedIn: true)
    }
    XCTAssertEqual(bound.map { $0.0.id }, [2])

    // The remote document stays usable when a floating panel disappears.
    // A same-frame replacement cannot satisfy show on the original ID.
    var reviewed = WindowStore()
    try reviewed.supplement(Array(records.prefix(3)), pid: 22, app: "Lab")
    let remote = WindowSpace(current: false, orderedIn: true)
    let local = WindowSpace(current: true, orderedIn: true)
    func visible(_ live: [WindowLayer], other: WindowSpace = remote) -> CGWindowID? {
      reviewed.displayedDocument(live.map { ($0, "Same") }, pid: 22) { $0 == 2 ? other : local }
    }
    XCTAssertEqual(visible([layers[1], layers[0]]), 1)
    XCTAssertEqual(visible([layer(9, 0), layers[1]]), 2)
    XCTAssertNil(visible([layer(9, 0), layers[2]]))
    XCTAssertNil(visible([layer(2, 0, onScreen: false, owner: 33)]))
    XCTAssertNil(visible([layers[1]], other: WindowSpace(current: false, orderedIn: nil)))
    XCTAssertNil(visible([layers[1]], other: WindowSpace(current: false, orderedIn: false)))

    // With no AX object, even identical records cannot exclude number reuse.
    let twins = [layer(1, 0), layer(2, 0)].map { ($0, "Same") }
    var first = WindowStore()
    try first.supplement(twins, pid: 22, app: "Lab")
    var next = WindowStore()
    try next.supplement(twins.reversed(), pid: 22, app: "Lab")
    XCTAssertEqual(next.published.count, 2)
    XCTAssertEqual(Set(next.catalog.values).count, 2)
    XCTAssertTrue(Set(first.catalog.values).isDisjoint(with: next.catalog.values))
    for token in Array(first.catalog.values) + Array(next.catalog.values) {
      XCTAssertThrowsError(try next.explicitTarget(token))
      XCTAssertThrowsError(try next.readable(token))
    }
    XCTAssertTrue(next.identities.isEmpty)
    XCTAssertNil(next.snapshot)
  }

  func testWindowNumbersDisambiguateTwinsWithoutAuthorizingScreenPlacement() throws {
    let first = layer(72, 0)
    let parked = layer(73, 0, onScreen: false)
    let records = [(parked, "Lab"), (first, "Lab")]
    let rect = first.bounds
    func match(_ numbers: [CGWindowID?]) throws -> [WindowLayer.Association] {
      try WindowLayer.associations(records, pid: 22, peers: numbers.map { _ in rect }, numbers: numbers)
    }
    XCTAssertEqual(try match([72, 73]), [.bound(first), .bound(parked)])
    XCTAssertEqual(try match([73, 72]), [.bound(parked), .bound(first)])
    XCTAssertEqual(try match([nil, nil]), [.metadataOnly, .metadataOnly])
    XCTAssertEqual(try match([nil]), [.metadataOnly])
    XCTAssertEqual(try match([72, nil]), [.bound(first), .metadataOnly])
    XCTAssertEqual(try match([]), [])
    for numbers: [CGWindowID?] in [[72, 72], [0], [74]] {
      XCTAssertThrowsError(try match(numbers))
    }
    XCTAssertThrowsError(try WindowLayer.associations(records, pid: 23, peers: [rect], numbers: [72]))
    XCTAssertEqual(try WindowLayer.associations(nil, pid: 22, peers: [rect], numbers: [72]), [.axOnly])
    XCTAssertEqual(try WindowLayer.associations([(first, "")], pid: 22, peers: [rect], numbers: [nil]),
      [.bound(first)])
    XCTAssertEqual(try WindowLayer.associations([(layer(72, 2), "")], pid: 22, peers: [rect], numbers: [72]),
      [.metadataOnly])
    let other = layer(74, 0, width: 50)
    let separate = [(other, "Lab"), (first, "Lab")]
    let unnumbered = try WindowLayer.associations(separate, pid: 22,
      peers: [rect, other.bounds], numbers: [nil, nil])
    XCTAssertEqual(unnumbered, [.presentation(72), .presentation(74)])
    XCTAssertThrowsError(try WindowLayer.associations(separate, pid: 22,
      peers: [rect, other.bounds], numbers: [74, 72]))

    let original = WindowDiscovery.row("original", app: "Lab", title: "Lab", bounds: rect,
      onScreen: true, currentSpace: nil)
    var mixed = WindowStore(snapshot: WindowSnapshot(
      id: "old", instance: "app", rows: [:], inventoryConsistent: true))
    try mixed.supplement([(parked, ""), (first, "Lab")], pid: 22, app: "Lab", associated: [72: original])
    XCTAssertEqual(mixed.published.count, 2)
    XCTAssertEqual(mixed.published.first?["metadataOnly"] as? Bool, true)
    XCTAssertEqual(mixed.published.last?["windowId"] as? String, "original")
    XCTAssertEqual(Set(mixed.catalog.keys), [73])
    XCTAssertNil(mixed.snapshot)
  }

  func testRecycledNumberCannotCarryAnOriginalBindingAcrossWindowsOrRestarts() throws {
    func binding(_ ax: String, start: UInt64 = 1, pid: pid_t = 22, number: CGWindowID? = 72)
      -> AXWindowBinding<String> {
      .init(pid: pid, launched: start, element: ax, number: number)
    }
    let original = binding("ax-original")
    let bounds = layer(72, 0).bounds
    func sample(_ owner: AXWindowBinding<String>, catalog: CGWindowID? = 72,
      rect: CGRect? = nil, title: String = "Document") -> WindowSample<String> {
      .init(binding: owner, catalogID: catalog, rect: rect ?? bounds, title: title)
    }
    let listed = sample(original)
    let moved = bounds.offsetBy(dx: -60, dy: 15)
    let source = CaptureSurface(window: 72, bounds: bounds, content: bounds, scale: 1)
    let frame = try source.geometry(maxEdge: 512)
    for rect in [moved, bounds.insetBy(dx: 1, dy: 1)] {
      let fresh = sample(original, rect: rect)
      XCTAssertTrue(fresh.continues(listed))
      XCTAssertFalse(listed.matches(rect: rect, title: listed.title))
      XCTAssertThrowsError(try source.verify(
        CaptureSurface(window: 72, bounds: rect, content: rect, scale: 1),
        geometry: frame, width: frame.width, height: frame.height))
    }
    let renamed = sample(original, title: "Next")
    XCTAssertTrue(renamed.continues(listed))
    XCTAssertFalse(listed.matches(rect: bounds, title: renamed.title))
    XCTAssertTrue(renamed.matches(rect: bounds, title: renamed.title))
    let gap = sample(original, catalog: nil, rect: moved)
    XCTAssertTrue(gap.continues(listed))
    XCTAssertTrue(renamed.continues(gap))
    XCTAssertFalse(sample(original, catalog: 73).continues(gap))
    let conflicting = sample(original, catalog: 73)
    XCTAssertFalse(conflicting.continues(conflicting))
    let unnumbered = binding("ax-original", number: nil)
    XCTAssertTrue(sample(unnumbered, rect: moved).continues(sample(unnumbered)))
    XCTAssertFalse(sample(unnumbered, catalog: nil).continues(sample(unnumbered)))
    XCTAssertFalse(sample(unnumbered, catalog: 73).continues(sample(unnumbered)))
    for replacement in [
      binding("ax-new"), binding("ax-original", start: 2), binding("ax-original", pid: 23),
      binding("ax-original", number: 73), binding("ax-original", number: nil),
    ] {
      XCTAssertFalse(sample(replacement).continues(listed))
    }
  }

  func testRejectsDuplicateAndInvalidIDsBeforePublishing() {
    let item = layer(3, 0)
    for layers in [[item, item], [layer(0, 1)], [item, layer(3, 2)]] {
      XCTAssertThrowsError(try WindowLayer.metadata(layers.map { ($0, "") }, pid: 22, associated: []) { _ in
        WindowSpace(current: nil, orderedIn: nil)
      })
    }
    let row = WindowDiscovery.row("old", app: "Lab", title: "Lab", bounds: item.bounds,
      onScreen: true, currentSpace: true)
    for replacement in [layer(4, 0), layer(3, 0, owner: 23), layer(3, 2)] {
      var sample = WindowStore()
      XCTAssertThrowsError(try sample.supplement([(replacement, "Lab")], pid: 22, app: "Lab",
        associated: [3: row]))
      XCTAssertTrue(sample.published.isEmpty)
      XCTAssertTrue(sample.catalog.isEmpty)
    }
    var oversized = WindowStore()
    let tooMany = (1...129).map { (layer(CGWindowID($0), 0), "") }
    XCTAssertThrowsError(try oversized.supplement(tooMany, pid: 22, app: "Lab"))
    XCTAssertTrue(oversized.published.isEmpty)
    XCTAssertTrue(oversized.catalog.isEmpty)
  }

  func testResamplingRejectsWindowMutationAndDoesNotUseTitleAsIdentity() {
    let item = layer(3, 0)
    XCTAssertTrue(WindowLayer.unchanged([(item, "Old")], [(item, "New")]))
    for changed in [layer(4, 0), layer(3, 2), layer(3, 0, owner: 45),
                    layer(3, 0, width: 81), layer(3, 0, onScreen: false)] {
      XCTAssertFalse(WindowLayer.unchanged([(item, "Same")], [(changed, "Same")]))
    }
    XCTAssertFalse(WindowLayer.unchanged([(item, "Same")], []))
    XCTAssertFalse(WindowLayer.unchanged([(item, "a"), (item, "a")], [(item, "b"), (item, "b")]))
  }
}
