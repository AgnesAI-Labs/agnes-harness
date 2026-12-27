import AppKit
import XCTest

@testable import CUAFeatures

final class WindowWaitTests: XCTestCase {
  func testShortTreeWaitLeavesTimeForReadsAndDoesNotRefreshRecoveryOnPoll() throws {
    var time = ContinuousClock.now
    let deadline = time + .milliseconds(100)
    let budget = AXReadBudget.wait(limit: 2, deadline: deadline, check: {}, now: { time })
    budget.reserved = 1
    XCTAssertGreaterThan(try budget.timeout(), 0)
    XCTAssertLessThanOrEqual(try budget.timeout(), 0.05)
    try budget.recovering { try budget.spend(2) }
    time += .milliseconds(10)
    XCTAssertThrowsError(try budget.recovering { try budget.spend() })
    XCTAssertNoThrow(try budget.spend())
    time += .milliseconds(45)
    XCTAssertThrowsError(try budget.spend())
    budget.reserved = 0
    XCTAssertGreaterThan(try budget.timeout(), 0)
    time = deadline
    XCTAssertThrowsError(try budget.timeout())
  }

  func testTreeChangesFitTheSharedWaitContractAndRetireTheBaseline() throws {
    struct Sample: Decodable {
      let kind: String
      let n, added, removed, updates: Int
      let partial, changed, reordered: Bool
    }
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../cua-testkit/vectors/tree-wait.json")
    let samples = try JSONDecoder().decode([Sample].self, from: Data(contentsOf: file))
    XCTAssertFalse(samples.isEmpty)
    for sample in samples {
      let all = Array(0..<sample.n)
      let before = sample.kind == "add" ? [] : all
      let after: [Int]
      switch sample.kind {
      case "remove", "truncated": after = []
      case "order": after = all.reversed()
      default: after = all
      }
      var active = ["target": before], comparisons = [String: [Int]]()
      let delta = try TreeDelta.consume("target", active: &active, comparisons: &comparisons) { baseline in
        TreeDelta.compare(baseline, after, completeBefore: true, completeAfter: sample.kind != "truncated") { i, j in
          let focusChanged = sample.kind == "focus" && (i == 0) != (j == 1)
          return sample.kind == "update" || focusChanged ? "old-\(i)" : nil
        }
      }
      let expected: Object = [
        "partial": sample.partial, "added": sample.added, "removed": sample.removed,
        "updated": (0..<sample.updates).map { "old-\($0)" }, "reordered": sample.reordered,
      ]
      XCTAssertTrue(NSDictionary(dictionary: delta.row).isEqual(to: expected), "\(sample.kind) \(sample.n)")
      XCTAssertEqual(delta.changed, sample.changed)
      XCTAssertTrue(active.isEmpty && comparisons.isEmpty)
    }
  }

  private func stable(_ source: String, quiet: Int = 80, timeout: Int = 300) throws -> WindowWait {
    try WindowWait([
      "appHandle": "i", "condition": "stable", "source": source, "windowId": "a",
      "after": "base", "quietMs": quiet, "timeoutMs": timeout,
    ])
  }

  func testTreeWaitRequiresDeliveryAndPartialEvidenceCannotProveStability() throws {
    let change = try WindowWait([
      "appHandle": "i", "windowId": "a", "after": "base", "timeoutMs": 300,
    ])
    let quiet = try stable("tree")
    typealias Entry = TreeIdentity<Int>
    let root = Entry(node: 0, role: kAXWindowRole, parent: nil)
    func button(_ index: Int) -> Entry { Entry(node: index, role: kAXButtonRole, parent: 0) }
    let before = [root, button(1), button(2), button(3)]
    let after = [root, button(2), button(1), button(4)]
    for summary in [false, true] {
      let pages = StatePages(lease: "lease", app: "i", window: "a", snapshot: "base", windows: [],
        options: try StateOptions([:]), order: [0, 2, 1, 3], limits: [], unreadable: false)
      func read(_ cursor: String?, limit: Int) throws -> Object {
        try pages.read(cursor: cursor, byteLimit: limit, check: {}) { index in
          ["elementId": "old-\(index)", "role": before[index].role, "label": String(repeating: "x", count: 300)]
        }
      }
      let first = try read(nil, limit: summary ? 500 : 800)
      let cursor = try first.string("nextCursor")
      for wait in [change, quiet] {
        XCTAssertThrowsError(try wait.treeBaselineComplete(pages: pages, nativeComplete: true)) {
          XCTAssertEqual($0 as? Refusal, .stale)
        }
      }
      let last = try read(cursor, limit: 4096)
      XCTAssertNil(last["nextCursor"])
      XCTAssertEqual(last["truncated"] as? Bool, true)
      let full = try change.treeBaselineComplete(pages: pages, nativeComplete: true)
      XCTAssertEqual(full, !summary)
      if summary {
        XCTAssertThrowsError(try quiet.treeBaselineComplete(pages: pages, nativeComplete: true)) {
          XCTAssertEqual($0 as? Refusal, .stale)
        }
      } else {
        XCTAssertTrue(try quiet.treeBaselineComplete(pages: pages, nativeComplete: true))
      }
      XCTAssertFalse(try change.treeBaselineComplete(pages: pages, nativeComplete: false))
      XCTAssertThrowsError(try quiet.treeBaselineComplete(pages: pages, nativeComplete: false))
      let delta = Entry.delta(before, after, complete: full, reference: { "old-\($0)" }) { i, _ in
        i == 1 ? "old-1" : nil
      }
      XCTAssertEqual(delta.updated, ["old-1"])
      XCTAssertEqual(delta.partial, summary)
      XCTAssertEqual(delta.added, summary ? 0 : 1)
      XCTAssertEqual(delta.removed, summary ? 0 : 1)
      XCTAssertEqual(delta.reordered, !summary)
      var active = ["a": before], comparisons = [String: [Entry]]()
      let unchanged = try TreeDelta.consume("a", active: &active, comparisons: &comparisons) { baseline in
        Entry.delta(baseline, before, complete: full, reference: { "old-\($0)" }) { _, _ in nil }
      }
      XCTAssertFalse(unchanged.changed)
      XCTAssertEqual(unchanged.partial, summary)
      XCTAssertTrue(active.isEmpty)
      XCTAssertEqual(comparisons.isEmpty, summary)
    }
  }

  func testStableUnchangedAndChangedAreDifferentFromTimeout() throws {
    for source in ["tree", "pixels"] {
      for value in ["before", "after"] {
        let start = ContinuousClock.now
        var now = start
        var reads = 0
        let result = try stable(source).run(
          baseline: "before", check: {}, now: { now }, pause: { now += .milliseconds($0) }
        ) { _ in
          reads += 1
          return value
        }
        XCTAssertTrue(reads >= 2)
        XCTAssertGreaterThanOrEqual(now, start + .milliseconds(80))
        XCTAssertEqual(result["matched"] as? Bool, true)
        XCTAssertEqual(result["changed"] as? Bool, value == "after")
        XCTAssertEqual(result["timedOut"] as? Bool, false)
      }
    }
  }

  func testTransientChangeResetsQuietIntervalAndLateFrameCannotSucceed() throws {
    var now = ContinuousClock.now
    var samples = ["a", "b", "b", "b"]
    let result = try stable("tree", timeout: 119).run(
      baseline: "a", check: {}, now: { now }, pause: { now += .milliseconds($0) }
    ) { _ in samples.removeFirst() }
    XCTAssertEqual(result["timedOut"] as? Bool, true)
    XCTAssertEqual(result["matched"] as? Bool, false)
    XCTAssertEqual(result["changed"] as? Bool, false)
    let late = try stable("pixels").run(
      baseline: "a", check: {}, now: { now }, pause: { now += .milliseconds($0) }
    ) { _ in now += .seconds(1); return "b" }
    XCTAssertEqual(late["timedOut"] as? Bool, true)
  }

  func testInputDuringReadSignalsBusyAndReobservationDoesNotResume() throws {
    var count = 0
    let fence = SessionFence(activity: { count })
    try fence.open("desktop", 1)
    try fence.observeActivity(count)
    let check = WindowWait.activityGuard(fence, lease: "desktop", epoch: 1)
    XCTAssertThrowsError(try stable("tree").run(baseline: "a", check: check) { _ in
      count += 1
      return "b"
    }) { XCTAssertTrue($0 is UserBusy) }
    try fence.observeActivity(count)
    XCTAssertThrowsError(try fence.requireControl()) { XCTAssertTrue($0 is UserBusy) }
  }

  func testRevocationOrDroppedSampleCannotBecomeStability() throws {
    for failure in [Refusal.forbidden, .unavailable, .stale] {
      var now = ContinuousClock.now
      var reads = 0
      XCTAssertThrowsError(
        try stable("pixels").run(
          baseline: "a", check: { if reads == 2 { throw failure } },
          now: { now }, pause: { now += .milliseconds($0) }
        ) { _ in
          reads += 1
          if reads == 2 && failure == .unavailable { throw failure }
          return "a"
        }
      ) { XCTAssertEqual($0 as? Refusal, failure) }
      XCTAssertEqual(reads, 2)
    }
  }

  func testInstanceMembershipIgnoresOrderAndRejectsPartialIdentity() throws {
    let request = try WindowWait([
      "appHandle": "i", "after": "s", "timeoutMs": 500, "condition": "windows",
    ])
    var now = ContinuousClock.now
    var windows = [["b", "a"], ["b"]]
    let result = try request.run(
      baseline: WindowSnapshot.membership(["a", "b"]), check: {}, now: { now },
      pause: { now += .milliseconds($0) }
    ) { _ in try WindowSnapshot.membership(windows.removeFirst()) }
    XCTAssertEqual(result["changed"] as? Bool, true)
    XCTAssertTrue(windows.isEmpty)
    XCTAssertThrowsError(try WindowSnapshot.membership(["a", "a"]))
    XCTAssertThrowsError(try WindowSnapshot.membership(Array(0...128)))
    let rect = CGRect(x: 0, y: 0, width: 300, height: 180)
    let parked = WindowLayer(id: 7, pid: 1, bounds: rect, layer: 0, alpha: 1, onScreen: false)
    XCTAssertThrowsError(try WindowSnapshot.checkRemoval([parked], pid: 1, id: nil, bounds: rect))
    XCTAssertThrowsError(try WindowSnapshot.checkRemoval([parked], pid: 1, id: 7,
      bounds: rect.offsetBy(dx: 500, dy: 0)))
    XCTAssertNoThrow(try WindowSnapshot.checkRemoval([parked], pid: 2, id: nil, bounds: rect))
    XCTAssertNoThrow(try WindowSnapshot.checkRemoval([], pid: 1, id: 7, bounds: rect))
  }

  func testRejectsMixedTargetsSourcesAndInvalidBudgets() {
    XCTAssertThrowsError(try stable("tree", quiet: 0))
    XCTAssertThrowsError(try stable("tree", quiet: 301))
    XCTAssertThrowsError(try stable("tree", timeout: 5001))
    XCTAssertThrowsError(try stable("windows"))
    for condition in ["windows", "focus", "state", "pixels", "stable", "unknown"] {
      XCTAssertThrowsError(try WindowWait([
        "action": "wait", "condition": condition, "instance": "i", "target": "a",
        "after": "base", "timeoutMs": 100,
      ]))
    }
  }

  func testStateWaitNeedsPositiveEvidenceOnTheSameWindow() throws {
    let request = try WindowWait([
      "appHandle": "i", "windowId": "w", "after": "s", "timeoutMs": 160, "condition": "state",
    ])
    let rect = CGRect(x: 12, y: 20, width: 260, height: 130)
    let window = WindowLayer(id: 7, pid: 1, bounds: rect, layer: 0, alpha: 1)
    let cover = WindowLayer(id: 9, pid: 2, bounds: rect, layer: 0, alpha: 1)
    func place(_ layers: [WindowLayer], minimized: Bool = false) -> WindowPlacement {
      WindowPlacement(hidden: false, minimized: minimized, pid: 1, bounds: rect,
        index: 0, peers: [rect], layers: layers)
    }
    for state in ["unknown", "visible"] {
      let before = WindowSnapshot.State(bounds: rect, visibility: state)
      let start = ContinuousClock.now
      var now = start
      for returns in [false, true] {
        now = start
        let result = try request.run(baseline: before, check: {}, now: { now },
          pause: { now += .milliseconds($0) }) { _ in
          let layers = returns && now >= start + .milliseconds(80) ? [cover, window] : []
          return try before.sample(place(layers), bounds: rect, expected: 7)
        }
        XCTAssertEqual(result["matched"] as? Bool, returns)
        XCTAssertEqual(result["timedOut"] as? Bool, !returns)
        XCTAssertEqual(now, start + .milliseconds(returns ? 80 : 160))
      }
      XCTAssertThrowsError(try before.sample(place([window]), bounds: rect, expected: 8))
      XCTAssertEqual(try before.sample(place([], minimized: true), bounds: rect,
        expected: 7).visibility, "minimized")
    }
  }

  func testForegroundAndReceivingWindowVaryIndependently() throws {
    // During a relist the receiver moved from A to B. Only C still has a
    // comparable focus baseline. A missing endpoint cannot prove even that.
    let start = (active: false, receiver: "A")
    let end = (active: false, receiver: "B")
    for target in ["A", "B"] {
      XCTAssertNil(WindowDiscovery.stableFocus(for: target, before: start, after: end))
    }
    XCTAssertEqual(WindowDiscovery.stableFocus(for: "C", before: start, after: end),
      WindowSnapshot.Focus(active: false, receiver: false))
    XCTAssertNil(WindowDiscovery.stableFocus(for: "C", before: start, after: nil))
    XCTAssertNil(WindowDiscovery.stableFocus(for: "C", before: nil, after: end))
    XCTAssertNil(WindowDiscovery.stableFocus(for: "A", before: start, after: (true, "A")))
    let request = try WindowWait([
      "appHandle": "i", "windowId": "w", "after": "s", "timeoutMs": 500, "condition": "focus",
    ])
    let before = try XCTUnwrap(WindowDiscovery.stableFocus(for: "A", before: start, after: start))
    XCTAssertEqual(before, WindowSnapshot.Focus(active: false, receiver: true))
    for after in [
      WindowSnapshot.Focus(active: true, receiver: true),
      WindowSnapshot.Focus(active: false, receiver: false),
    ] {
      let result = try request.run(baseline: before, check: {}) { _ in after }
      XCTAssertEqual(result["matched"] as? Bool, true)
    }
  }

  func testPixelBaselineRejectsSwappedWindowGeometryAndMask() throws {
    let rect = CGRect(x: 0, y: 0, width: 90, height: 90)
    func frame(_ id: CGWindowID = 23, _ width: Int = 90, mask: [CGRect]? = nil, value: UInt8 = 1)
      -> Frame
    {
      Frame(window: id, bounds: rect, captured: .now, png: Data([value]), width: width,
            height: 90, regions: mask ?? [rect], thumbnail: nil)
    }
    let pixels = try PixelBaseline(observation: "o", frame: frame())
    XCTAssertEqual(try pixels.compare(frame()), pixels.digest)
    XCTAssertNotEqual(try pixels.compare(frame(value: 2)), pixels.digest)
    XCTAssertThrowsError(try pixels.compare(frame(24)))
    XCTAssertThrowsError(try pixels.compare(frame(23, 89)))
    XCTAssertThrowsError(try pixels.compare(frame(mask: [])))
  }
}
