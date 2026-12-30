import AppKit
import MacPrivateAPI

// Read-only WindowServer space queries. This bridge never switches Spaces
// or posts input.
struct WindowSpace {
  let current: Bool?
  let orderedIn: Bool?

  // A window can be displayed on its own Space while off the user's screen.
  // A Stage Manager thumbnail needs separate full-size proof.
  func displayed(onScreen: Bool, stageManager: Bool) -> Bool {
    !stageManager && orderedIn == true && current == onScreen
  }

  // A cover may move between samples. Both placements must still identify
  // the same full-size window, with independent ordering and Space evidence.
  func satisfiesShow(listed: WindowPlacement, current: WindowPlacement, stageManager: Bool) -> Bool {
    guard let id = listed.id, id == current.id else { return false }
    return displayed(onScreen: true, stageManager: stageManager)
  }

  func permitsRecovery(_ association: WindowLayer.Association, id: CGWindowID, bounds: CGRect,
    stageManager: Bool) -> Bool {
    restoreOperation(association, id: id, bounds: bounds, number: nil, stageManager: stageManager) == .restore
  }

  // A remote restore requires AX and WindowServer to independently identify
  // the same minimized window. Never infer a restore from off-screen bounds.
  func restoreOperation(_ association: WindowLayer.Association, id: CGWindowID, bounds: CGRect,
    number: CGWindowID?, stageManager: Bool) -> WindowOperation? {
    guard !stageManager, let current, orderedIn == false, id != kCGNullWindowID,
      case .bound(let layer) = association, layer.id == id, layer.layer == 0,
      layer.bounds == bounds, !layer.onScreen else { return nil }
    if current { return .restore }
    guard number == id else { return nil }
    return .restoreElsewhere
  }

  static func currentDisplays() throws -> [String: UInt64] {
    guard let result = api.currentSpaces() else { throw Refusal.unavailable }
    return result
  }

  static var stageManager: Bool {
    UserDefaults(suiteName: "com.apple.WindowManager")?.bool(forKey: "GloballyEnabled") == true
  }

  static func membership(_ spaces: [NSNumber]?, displaySpace: UInt64) -> Bool? {
    guard displaySpace > 0, let spaces else { return nil }
    var found = false
    var known = false
    for number in spaces {
      guard CFGetTypeID(number) == CFNumberGetTypeID(),
        let id = UInt64(number.stringValue), id <= UInt64(Int64.max) else { return nil }
      if id == 0 { continue }
      known = true
      if id == displaySpace { found = true }
    }
    return known ? found : nil
  }

  // A different non-current Space also reads as current == false. Pin the
  // actual memberships across a remote restore, ignoring placeholder IDs.
  static func remoteSpaces(_ spaces: [NSNumber]?, displaySpace: UInt64?) -> Set<UInt64>? {
    guard let spaces, let displaySpace, membership(spaces, displaySpace: displaySpace) == false
    else { return nil }
    return Set(spaces.map { $0.uint64Value }.filter { $0 != 0 })
  }

  static func remoteSpaces(of id: CGWindowID) -> Set<UInt64>? {
    let facts = api.facts(id)
    return remoteSpaces(facts.spaces, displaySpace: facts.current)
  }

  // An unordered surface with no assigned Space is not a parked document.
  // Absence of a query result, a placeholder ID, or ordering alone proves nothing.
  static func detached(_ layer: WindowLayer,
    facts: (CGWindowID) -> (ordered: Bool?, spaces: [NSNumber]?, current: UInt64?) = api.facts
  ) -> Bool {
    guard !layer.onScreen, layer.id != kCGNullWindowID, !stageManager else { return false }
    let sample = facts(layer.id)
    return sample.ordered == false && sample.spaces?.isEmpty == true && (sample.current ?? 0) > 0
  }

  static func read(_ id: CGWindowID) -> Self {
    let facts = api.facts(id)
    let current = facts.current.flatMap { membership(facts.spaces, displaySpace: $0) }
    return Self(current: current, orderedIn: facts.ordered)
  }

  private static let api = WindowServerAPI()
}

extension WindowIdentity {
  // App-wide unhide remains local. Only a selected minimized AX window can
  // be restored on a different Space.
  func checkShowSpace(minimized: Bool = false) throws -> WindowOperation {
    let owner = window.owner
    guard let id = catalogID, priorID == nil || priorID == id, window.numberIsCurrent
    else { throw Refusal.stale }
    let records = try WindowLayer.catalog(pid: owner.pid)
    let association = try WindowLayer.associations(records, pid: owner.pid,
      peers: [rect], numbers: [window.binding.number])[0]
    let space = WindowSpace.read(id)
    guard owner.isCurrent else { throw Refusal.stale }
    if !minimized {
      guard space.permitsRecovery(association, id: id, bounds: rect, stageManager: WindowSpace.stageManager)
      else { throw Refusal.unavailable }
      return .unhide
    }
    guard let operation = space.restoreOperation(association, id: id, bounds: rect,
      number: window.binding.number, stageManager: WindowSpace.stageManager)
    else { throw BackgroundRestoreUnavailable() }
    return operation
  }
}
