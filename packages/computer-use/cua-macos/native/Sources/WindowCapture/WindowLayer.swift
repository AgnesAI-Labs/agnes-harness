import AppKit

extension WindowLayer {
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
      (try inventory(pid: pid).filter { !WindowSpace.detached($0) }, try current())
    }
  }

  static func consistent(pid: pid_t, retries: Int = 2, check: () throws -> Void,
    sample: () throws -> ([WindowLayer], [WindowLayer])) throws -> [WindowLayer] {
    for attempt in 0...retries {
      try check()
      let (inventory, ordered) = try sample()
      try check()
      let documents = inventory.filter { $0.layer == 0 }
      let ids = Set(documents.map(\.id))
      let combined = ordered + documents.filter { !$0.onScreen }
      // Include every use of an owner's number, even a conflicting owner
      // or level in the stacking sample. A parked twin cannot mask reuse.
      let candidates = combined.filter { ($0.pid == pid && $0.layer == 0) || ids.contains($0.id) }
      if sameLayers(documents, candidates) { return combined }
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

  // Only a scoped, authorized inventory may request names. Geometry and
  // stacking checks never receive the titles of other applications.
  static func catalog(pid: pid_t) throws -> [(WindowLayer, String)] {
    try read(.excludeDesktopElements, owner: pid) { layer, info in
      (layer, info[kCGWindowName as String] as? String ?? "")
    }.filter { !WindowSpace.detached($0.0) }
  }

  private static func read(_ options: CGWindowListOption, owner: pid_t?) throws -> [WindowLayer] {
    try read(options, owner: owner) { layer, _ in layer }
  }

  // The standalone animation process draws click-through panels at the operated window's level.
  // They are never an application window, are excluded from visibility and hit-testing evidence.
  private static func isAnimator(_ pid: pid_t) -> Bool {
    guard pid > 1 else { return false }
    var buffer = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return false }
    return URL(fileURLWithPath: String(cString: buffer)).lastPathComponent == "agh-cua-animator"
  }

  private static func read<T>(_ options: CGWindowListOption, owner: pid_t?,
    project: (WindowLayer, Object) -> T) throws -> [T]
  {
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [Object]
    else { throw Refusal.unavailable }
    return try list.compactMap { info in
      guard let pid = info[kCGWindowOwnerPID as String] as? pid_t else { throw Refusal.unavailable }
      if owner == nil, isAnimator(pid) { return nil }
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
      return project(row, info)
    }
  }

  static func hasDocument(_ layers: [WindowLayer], pid: pid_t) -> Bool {
    layers.contains { $0.pid == pid && $0.layer == 0 }
  }

  // A newly appeared floating panel is not evidence of an empty app.
  static func vetoesReopen(_ layers: [WindowLayer], pid: pid_t) -> Bool {
    hasDocument(layers, pid: pid) || layers.contains {
      $0.pid == pid && $0.onScreen && !$0.bounds.isEmpty
    }
  }

  // AX can omit a sibling that application-wide unhide or activation would expose.
  // A hidden document may have no CG entry. Never select it by geometry alone.
  static func checkSingle(_ layers: [WindowLayer], pid: pid_t, bounds: CGRect, id: CGWindowID?) throws {
    let documents = layers.filter { $0.pid == pid && $0.layer == 0 }
    // An absent hidden number is possible. Reuse by another process or
    // another level is positive evidence against the old binding.
    if let id {
      guard id != kCGNullWindowID,
        layers.allSatisfy({ $0.id != id || ($0.pid == pid && $0.layer == 0) })
      else { throw Refusal.stale }
    }
    guard documents.count <= 1,
      documents.allSatisfy({ $0.bounds == bounds && (id == nil || $0.id == id) })
    else { throw Refusal.ambiguous }
  }

  static func visibility(
    _ layers: [WindowLayer], pid: pid_t, bounds: CGRect, id: CGWindowID? = nil, field: CGRect? = nil,
    ignoringSameOwner: Bool = false
  ) -> Visibility {
    let matches = layers.indices.filter {
      layers[$0].pid == pid && layers[$0].bounds == bounds && layers[$0].layer == 0
    }
    guard matches.count == 1, let index = matches.first, !bounds.isEmpty,
      layers[index].id != kCGNullWindowID, layers.filter({ $0.id == layers[index].id }).count == 1,
      layers[index].onScreen, id == nil || layers[index].id == id, layers[index].alpha == 1
    else { return .unknown }
    let region = field ?? bounds
    guard region.isFiniteRect, !region.isEmpty, bounds.contains(region) else { return .unknown }
    for layer in layers[..<index] where layer.onScreen && layer.alpha > 0 && layer.bounds.intersects(region)
      && !(ignoringSameOwner && layer.pid == pid)
    {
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
