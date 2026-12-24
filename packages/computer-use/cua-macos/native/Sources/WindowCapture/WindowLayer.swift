import AppKit

// WindowServer returns front-to-back metadata. Only the target can supply pixels.
// Never use another window's title, application name or AX contents as evidence.
struct WindowLayer: Equatable {
  let id: CGWindowID
  let pid: pid_t
  let bounds: CGRect
  let layer: Int
  let alpha: CGFloat
  var onScreen = true

  enum Visibility: String { case visible, occluded, unknown }

  // Additional off-screen rows can veto an ambiguous binding or a reopen.
  // They cannot establish a Space, shelf membership or occlusion.
  static func current(includingOffscreenFor pid: pid_t) throws -> [WindowLayer] {
    try consistent(pid: pid, retries: 0, check: {})
  }

  // A launch animation can change alpha between the inventory and the
  // stacking query. Only discovery may resample. Never merge two attempts.
  static func discover(pid: pid_t, check: () throws -> Void) throws -> [WindowLayer] {
    try consistent(pid: pid, retries: 2, check: check)
  }

  static func consistent(pid: pid_t, retries: Int, check: () throws -> Void) throws -> [WindowLayer] {
    try consistent(pid: pid, retries: retries, check: check) {
      (try inventory(pid: pid), try current())
    }
  }

  static func consistent(pid: pid_t, retries: Int = 2, check: () throws -> Void,
    sample: () throws -> ([WindowLayer], [WindowLayer])) throws -> [WindowLayer] {
    for attempt in 0...retries {
      try check()
      let (inventory, ordered) = try sample()
      try check()
      let shown = ordered.filter { $0.pid == pid && $0.layer == 0 }
      let reported = inventory.filter { $0.onScreen && $0.layer == 0 }
      if shown.count == reported.count, shown.allSatisfy(reported.contains) {
        return ordered + inventory.filter { !$0.onScreen && $0.layer == 0 }
      }
      if attempt < retries { Thread.sleep(forTimeInterval: 0.025) }
    }
    throw Refusal.unavailable
  }

  static func inventory(pid: pid_t) throws -> [WindowLayer] {
    try read(.optionAll, owner: pid)
  }

  static func current() throws -> [WindowLayer] {
    try read(.optionOnScreenOnly, owner: nil)
  }

  func isFeedback(_ panel: CGWindowID?) -> Bool {
    pid == getpid() && id != kCGNullWindowID && id == panel
  }

  // Only a scoped, authorized inventory may request names. Geometry and
  // stacking checks never receive the titles of other applications.
  static func catalog(pid: pid_t) throws -> [(WindowLayer, String)] {
    try read(.excludeDesktopElements, owner: pid) { layer, info in
      (layer, info[kCGWindowName as String] as? String ?? "")
    }
  }

  private static func read(_ options: CGWindowListOption, owner: pid_t?) throws -> [WindowLayer] {
    try read(options, owner: owner) { layer, _ in layer }
  }

  private static func read<T>(_ options: CGWindowListOption, owner: pid_t?,
    project: (WindowLayer, Object) -> T) throws -> [T]
  {
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [Object]
    else { throw Refusal.unavailable }
    let panel = VisualCoordinator.shared.panelID
    return try list.compactMap { info in
      guard let pid = info[kCGWindowOwnerPID as String] as? pid_t else { throw Refusal.unavailable }
      let shown = owner == nil || info[kCGWindowIsOnscreen as String] as? Bool == true
      guard owner == nil || pid == owner else { return nil }
      guard let id = info[kCGWindowNumber as String] as? CGWindowID,
        let layer = info[kCGWindowLayer as String] as? Int,
        let alpha = info[kCGWindowAlpha as String] as? CGFloat, (0...1).contains(alpha),
        let rect = info[kCGWindowBounds as String] as? NSDictionary,
        let bounds = CGRect(dictionaryRepresentation: rect),
        bounds.isFiniteRect
      else { throw Refusal.unavailable }
      let row = WindowLayer(id: id, pid: pid, bounds: bounds, layer: layer, alpha: alpha, onScreen: shown)
      return row.isFeedback(panel) ? nil : project(row, info)
    }
  }

  static func hasDocument(_ layers: [WindowLayer], pid: pid_t) -> Bool {
    layers.contains { $0.pid == pid && $0.layer == 0 }
  }

  // AX can omit a sibling that application-wide unhide or activation would expose.
  // A hidden document may have no CG entry. Never select it by geometry alone.
  static func checkSingle(_ layers: [WindowLayer], pid: pid_t, bounds: CGRect, id: CGWindowID?) throws {
    let documents = layers.filter { $0.pid == pid && $0.layer == 0 }
    guard documents.count <= 1,
      documents.allSatisfy({ $0.bounds == bounds && (id == nil || $0.id == id) })
    else { throw Refusal.ambiguous }
  }

  static func visibility(
    _ layers: [WindowLayer], pid: pid_t, bounds: CGRect, id: CGWindowID? = nil
  ) -> Visibility {
    let matches = layers.indices.filter {
      layers[$0].pid == pid && layers[$0].bounds == bounds && layers[$0].layer == 0
    }
    guard matches.count == 1, let index = matches.first, !bounds.isEmpty,
      layers[index].id != kCGNullWindowID, layers.filter({ $0.id == layers[index].id }).count == 1,
      layers[index].onScreen, id == nil || layers[index].id == id, layers[index].alpha == 1
    else { return .unknown }
    for layer in layers[..<index] where layer.onScreen && layer.alpha > 0 && layer.bounds.intersects(bounds) {
      return .occluded
    }
    return .visible
  }

  static func requireVisible(id: CGWindowID, pid: pid_t, bounds: CGRect) throws {
    var display = CGDirectDisplayID()
    var count: UInt32 = 0
    guard CGGetDisplaysWithRect(bounds, 1, &display, &count) == .success, count == 1,
      CGDisplayBounds(display).contains(bounds),
      try visibility(current(), pid: pid, bounds: bounds, id: id) == .visible
    else { throw Refusal.forbidden }
  }
}
